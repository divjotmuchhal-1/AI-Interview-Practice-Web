/// <reference path="./.sst/platform/config.d.ts" />

/**
 * AWS deployment: SST runs OpenNext to turn the Next.js build into Lambda
 * functions behind CloudFront, with static files in S3. See README "Deploying".
 *
 * Two stages, and only these two:
 *   staging     a test copy on its own CloudFront URL, Stripe in test mode
 *   production  aicodingprep.com, live keys
 *
 * Cost: nothing here bills by the hour. No VPC, NAT gateway, EC2, RDS, warmers
 * or provisioned concurrency. Reserved concurrency (see `transform` below) caps
 * how many copies of each function can run at once, and spend is also capped
 * outside this file by AWS Budgets alerts and the project spend limit set in
 * AWS Settings.
 */

const PRODUCTION_DOMAIN = 'aicodingprep.com';

// The CloudFront certificate for aicodingprep.com and www, requested by hand
// in us-east-1 (CloudFront only reads certificates from there) and validated
// through Cloudflare DNS. Not a secret. Production refuses to deploy until it
// is filled in, so a production stack cannot be created by accident.
const PRODUCTION_CERT_ARN = 'arn:aws:acm:us-east-1:665767707711:certificate/a5f72b3f-96a9-480d-822e-f0d6987e657c';

// Runs in CloudFront before a request reaches the server function. Bots probe
// every site for WordPress, PHP and dotfiles (/wp-login.php, /.env, /.git), and
// each probe used to wake a server instance to render the 404 page. A burst of
// them filled the account's concurrency limit on 2026-12-27 and throttled real
// requests. The app serves none of these paths, so CloudFront answers them with
// a 404 itself. /.well-known/ stays open for standard verification files.
// String.raw keeps the regex backslashes intact.
const SCANNER_FILTER = String.raw`
  {
    const p = event.request.uri.toLowerCase();
    if (
      /\.(php\d?|aspx?|jsp|cgi|env|ini|bak|old|swp|sql|sqlite|log|ya?ml)$/.test(p) ||
      /^\/(wp-|wordpress|phpmyadmin|cgi-bin|xmlrpc)/.test(p) ||
      /\/\.(?!well-known\/)/.test(p)
    ) {
      return {
        statusCode: 404,
        statusDescription: 'Not Found',
        headers: { 'cache-control': { value: 'no-store' } },
      };
    }
  }
`;

export default $config({
  app(input) {
    const production = input?.stage === 'production';
    return {
      name: 'aicodingprep',
      home: 'aws',
      // Production resources survive `sst remove`, and `sst remove` refuses to
      // run against production at all. Staging is disposable.
      removal: production ? 'retain' : 'remove',
      protect: production,
      providers: {
        aws: {
          // The AWS project is locked to us-east-2, which is also where the
          // Supabase database lives.
          region: 'us-east-2',
          // Short-lived credentials from `aws login` (README, "Deploying").
          // An AWS_PROFILE environment variable overrides this.
          profile: 'aicodingprep-deploy',
        },
      },
    };
  },

  async run() {
    const stage = $app.stage;
    if (stage !== 'staging' && stage !== 'production') {
      throw new Error(`Unknown stage "${stage}". Use --stage staging or --stage production.`);
    }
    const production = stage === 'production';
    if (production && !PRODUCTION_CERT_ARN) {
      throw new Error('Set PRODUCTION_CERT_ARN in sst.config.ts before deploying production.');
    }

    // Set per stage with `sst secret set <Name> <value> --stage <stage>`. SST
    // stores them encrypted in this AWS account and refuses to deploy while any
    // declared secret is unset.
    const secret = {
      supabaseUrl:            new sst.Secret('SupabaseUrl'),
      supabaseAnonKey:        new sst.Secret('SupabaseAnonKey'),
      supabaseServiceRoleKey: new sst.Secret('SupabaseServiceRoleKey'),
      anthropicApiKey:        new sst.Secret('AnthropicApiKey'),
      stripeSecretKey:        new sst.Secret('StripeSecretKey'),
      stripePriceId:          new sst.Secret('StripePriceId'),
      stripeWebhookSecret:    new sst.Secret('StripeWebhookSecret'),
      // Where alarm emails go. A secret rather than a constant so the address
      // is not committed to the repository.
      alertEmail:             new sst.Secret('AlertEmail'),
    };

    // Staging lives on a CloudFront URL that only exists after the first
    // deploy, so its base URL is a secret set afterwards. Production's is fixed.
    const appUrl = production
      ? `https://${PRODUCTION_DOMAIN}`
      : new sst.Secret('AppUrl').value;

    const site = new sst.aws.Nextjs('Web', {
      domain: production
        ? {
            name: PRODUCTION_DOMAIN,
            redirects: [`www.${PRODUCTION_DOMAIN}`],
            // DNS stays in Cloudflare and is changed by hand at cutover.
            dns: false,
            cert: PRODUCTION_CERT_ARN,
          }
        : undefined,

      // The same variable names the app already reads from process.env, so no
      // application code changes. NEXT_PUBLIC_* values are inlined at build
      // time, which is why each stage gets its own build.
      environment: {
        NEXT_PUBLIC_SUPABASE_URL:      secret.supabaseUrl.value,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: secret.supabaseAnonKey.value,
        SUPABASE_SERVICE_ROLE_KEY:     secret.supabaseServiceRoleKey.value,
        ANTHROPIC_API_KEY:             secret.anthropicApiKey.value,
        STRIPE_SECRET_KEY:             secret.stripeSecretKey.value,
        STRIPE_PRICE_ID:               secret.stripePriceId.value,
        STRIPE_WEBHOOK_SECRET:         secret.stripeWebhookSecret.value,
        NEXT_PUBLIC_APP_URL:           appUrl,
      },

      server: {
        memory: '1024 MB',
        // SST's default is 20 seconds. Grading and long coach replies can run
        // longer, and 60 seconds is CloudFront's own ceiling.
        timeout: '60 seconds',
        runtime: 'nodejs24.x',
      },

      // No warmer: it would invoke the server on a schedule forever. A cold
      // start costs a second or two on the first request after idle time.
      warm: 0,

      edge: { viewerRequest: { injection: SCANNER_FILTER } },

      // OpenNext refuses to build a Next.js major more than two years past its
      // release, and Next.js 15 came out in October 2024. The Next.js team still
      // backports fixes to 15.5 (15.5.29 shipped 2026-11-03), so the override is
      // deliberate. The trailing "true" is required: OpenNext 3.9.14 reads a
      // bare flag at the end of the command as not set. Remove both lines when
      // the app moves to Next.js 16.
      openNextVersion: '3.9.14',
      buildCommand: 'npx --yes @opennextjs/aws@3.9.14 build --dangerously-use-unsupported-next-version true',

      assets: {
        // The Monaco editor files are versioned by the pinned monaco-editor
        // package and regenerated on install, so browsers may cache them for
        // good. next.config.ts sets this header too, but these files are
        // served straight from S3 and never pass through Next.js.
        fileOptions: [
          { files: 'monaco/**', cacheControl: 'public,max-age=31536000,immutable' },
        ],
      },

      transform: {
        server: (args) => {
          // Logs are for debugging recent problems; two weeks keeps storage
          // cost at zero in practice.
          args.logging = { ...args.logging, retention: '2 weeks' };
          // At most this many copies of the server run at once. Requests past
          // the cap are throttled and the ServerThrottles alarm emails. The cap
          // bounds the bill if bots flood the site: 100 copies at 1 GB cost
          // about $6 an hour. The account limit is 1000, shared by every
          // function in the account.
          args.concurrency = { reserved: production ? 100 : 10 };
        },
        // The app has no next/image, so only bots ever reach the image
        // optimizer. Five copies is plenty for that and keeps it cheap.
        imageOptimizer: (args) => {
          args.concurrency = { reserved: 5 };
        },
      },
    });

    // ── Alarms ───────────────────────────────────────────────────────────────
    // Both email the AlertEmail address when they fire and again when they
    // recover, so an alert is never left wondering whether the problem stopped.
    // AWS sends a confirmation email the first time; alarms are silent until
    // that link is clicked.
    const alerts = new aws.sns.Topic('Alerts');
    new aws.sns.TopicSubscription('AlertsEmail', {
      topic: alerts.arn,
      protocol: 'email',
      endpoint: secret.alertEmail.value,
    });

    const server = site.nodes.server!;
    const functionName = server.apply((s) => s.nodes.function.name);
    // SST names the log group with its own random suffix, not the function's,
    // so it cannot be derived from the function name. Taking it from the log
    // group resource also makes the filter wait until that group exists.
    const logGroupName = server.apply((s) => s.nodes.logGroup.apply((group) => group!.name));

    // The API routes catch their own failures and log them with console.error
    // rather than crashing, so Lambda's own Errors metric stays at zero even
    // when something is broken. Counting ERROR lines in the logs is what catches
    // a misconfigured key or a missing table.
    const errorMetric = 'ServerErrorLines';
    const namespace = `aicodingprep/${stage}`;
    new aws.cloudwatch.LogMetricFilter('ServerErrorLines', {
      logGroupName,
      pattern: '?ERROR ?"Task timed out"',
      metricTransformation: { name: errorMetric, namespace, value: '1' },
    });
    new aws.cloudwatch.MetricAlarm('ServerErrors', {
      alarmDescription: `aicodingprep ${stage}: the server logged errors in the last 5 minutes. Check CloudWatch Logs for the server function.`,
      namespace,
      metricName: errorMetric,
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      treatMissingData: 'notBreaching',
      alarmActions: [alerts.arn],
      okActions: [alerts.arn],
    });

    // Requests turned away because every reserved copy of the server was busy
    // (the cap is set in `transform` above). If this fires and no bot flood
    // explains it, real traffic has outgrown the cap, so raise it.
    new aws.cloudwatch.MetricAlarm('ServerThrottles', {
      alarmDescription: `aicodingprep ${stage}: requests were throttled at the Lambda concurrency limit.`,
      namespace: 'AWS/Lambda',
      metricName: 'Throttles',
      dimensions: { FunctionName: functionName },
      statistic: 'Sum',
      period: 300,
      evaluationPeriods: 1,
      threshold: 1,
      comparisonOperator: 'GreaterThanOrEqualToThreshold',
      treatMissingData: 'notBreaching',
      alarmActions: [alerts.arn],
      okActions: [alerts.arn],
    });

    return { url: site.url };
  },
});
