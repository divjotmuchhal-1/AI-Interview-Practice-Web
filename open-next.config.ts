// OpenNext build settings, read when SST deploys the app to AWS.
//
// The AI coach (/api/chat) streams its reply as server-sent events. Without the
// streaming wrapper, Lambda buffers the whole response and the reply appears
// all at once after it finishes instead of word by word.
export default {
  default: {
    override: {
      wrapper: 'aws-lambda-streaming',
    },
  },
};
