// Keep provider integration fixtures on loopback, including in child Node processes.
const net = require("node:net");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null ? first.host : typeof args[1] === "string" ? args[1] : undefined;
  if (host && !["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error("Test attempted a non-loopback connection");
  }
  return connect.apply(this, args);
};
