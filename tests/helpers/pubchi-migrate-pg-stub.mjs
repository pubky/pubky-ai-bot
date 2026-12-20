import { Server } from "node:net";
import pg from "pg";

// Observe the migrator itself, without probing a port after it exits.
Server.prototype.listen = () => {
  throw new Error("The migrator must never listen on a socket");
};

function result(rows = []) {
  return { rows, rowCount: rows.length };
}

class FakeClient {
  async query() {
    return result();
  }
  release() {}
}

class FakePool {
  async query() {
    return result();
  }
  async connect() {
    return new FakeClient();
  }
  async end() {}
  on() {
    return this;
  }
}

pg.Pool = FakePool;
