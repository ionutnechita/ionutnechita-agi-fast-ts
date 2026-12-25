import { connect, createServer, Server, Socket } from 'net';
import { AGIContext } from '../src/agi-context';
import { ContextOptions } from '../src/types';

export const AGI_VARIABLES = 'agi_network: yes\nagi_channel: PJSIP/100-00000001\nagi_uniqueid: 1700000000.1\n\n';

/**
 * A FastAGI session over a real TCP connection on the loopback interface:
 * `context` is the library side, `asterisk` is the raw socket a test uses to
 * play the part of Asterisk.
 */
export interface Session {
  context: AGIContext;
  asterisk: Socket;
  /** Everything the library has written to the socket so far. */
  received: () => string;
  /** Resolves once the library has written `count` complete lines. */
  waitForLines: (count: number) => Promise<string[]>;
  close: () => Promise<void>;
}

export const openSession = (options: ContextOptions = {}): Promise<Session> => {
  return new Promise((resolve, reject) => {
    let context: AGIContext | undefined;

    const server: Server = createServer((socket) => {
      context = new AGIContext(socket, { debug: false, ...options });
      context.once('variables', () => resolve(session));
    });

    let received = '';
    let asterisk: Socket;

    const lines = () => received.split('\n').slice(0, -1);

    const session: Session = {
      get context() { return context!; },
      get asterisk() { return asterisk; },
      received: () => received,
      waitForLines: async (count: number) => {
        const deadline = Date.now() + 2000;
        while (lines().length < count) {
          if (Date.now() > deadline) {
            throw new Error(`Expected ${count} lines from the library, got ${JSON.stringify(lines())}`);
          }
          await sleep(5);
        }
        return lines();
      },
      close: async () => {
        asterisk.destroy();
        if (context) {
          context.on('error', () => { });
          await context.close().catch(() => { });
        }
        await new Promise<void>((done) => server.close(() => done()));
      }
    } as Session;

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('No TCP address'));
        return;
      }

      asterisk = connect(address.port, '127.0.0.1', () => {
        asterisk.write(AGI_VARIABLES);
      });
      asterisk.setEncoding('utf8');
      asterisk.on('data', (chunk: string) => { received += chunk; });
      asterisk.on('error', () => { });
    });
  });
};

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
