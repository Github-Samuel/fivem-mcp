// A fake FXServer game port: answers `getinfo` and `rcon` out-of-band UDP
// datagrams the way the real one does (0xFFFFFFFF prefix, `infoResponse` /
// `print` replies), so the client can be tested without a server.
import dgram from 'node:dgram';

const PREFIX = Buffer.from([0xff, 0xff, 0xff, 0xff]);

export class FakeFxServer {
  constructor({ password = '', hostname = 'fake server', maxClients = 32, clients = 1, build = '3258', onCommand } = {}) {
    this.password = password;
    this.hostname = hostname;
    this.maxClients = maxClients;
    this.clients = clients;
    this.build = build;
    this.onCommand = onCommand ?? ((command) => `ran ${command}\n`);
    this.received = [];
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (message, remote) => this.handle(message, remote));
  }

  listen() {
    return new Promise((resolve) => {
      this.socket.bind(0, '127.0.0.1', () => resolve(this.socket.address().port));
    });
  }

  close() {
    return new Promise((resolve) => this.socket.close(resolve));
  }

  reply(remote, text) {
    this.socket.send(Buffer.concat([PREFIX, Buffer.from(text, 'utf8')]), remote.port, remote.address);
  }

  handle(message, remote) {
    this.received.push(message);
    if (message.length < 5 || message.readInt32LE(0) !== -1) return;

    const body = message.subarray(4).toString('utf8');
    const keyEnd = body.search(/[ \n]/);
    const key = keyEnd === -1 ? body : body.slice(0, keyEnd);
    const data = keyEnd === -1 ? '' : body.slice(keyEnd + 1);

    if (key === 'getinfo') {
      if (data.length > 8) return; // the real server drops long challenges silently
      const challenge = data.split(/[ \n]/)[0];
      this.reply(
        remote,
        `infoResponse\n\\sv_maxclients\\${this.maxClients}\\clients\\${this.clients}\\challenge\\${challenge}\\gamename\\CitizenFX\\protocol\\4\\hostname\\${this.hostname}\\gametype\\\\mapname\\\\iv\\${this.build}`,
      );
      return;
    }

    if (key === 'rcon') {
      const space = data.search(/[ \n]/);
      if (space <= 0 || space + 1 >= data.length) return;
      const password = data.slice(0, space);
      const command = data.slice(space + 1);

      if (!this.password) return this.reply(remote, 'print The server must set rcon_password to be able to use this command.\n');
      if (password !== this.password) return this.reply(remote, 'print Invalid password.\n');

      this.reply(remote, `print ${this.onCommand(command)}`);
    }
  }
}
