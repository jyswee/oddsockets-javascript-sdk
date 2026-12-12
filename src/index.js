const OddSockets = require('./OddSockets');
const Channel = require('./Channel');
const Peer = require('./Peer');

// Create the main export object that works with UMD
const OddSocketsSDK = OddSockets;

// Attach additional exports to the main constructor
OddSocketsSDK.OddSockets = OddSockets;
OddSocketsSDK.Channel = Channel;
OddSocketsSDK.Peer = Peer;

// Version info
OddSocketsSDK.version = require('../package.json').version;

// Convenience factory function
OddSocketsSDK.create = function(config) {
  return new OddSockets(config);
};

// Export the main object
module.exports = OddSocketsSDK;
