import { describe, it, expect, afterEach } from 'bun:test';
import { connect, createServer, Socket } from 'net';
import { openSession, Session, sleep, AGI_VARIABLES } from './helpers';
import { AGIServer } from '../src/agi-server';
import { AGIContext } from '../src/agi-context';
import { AGIConnectionManager } from '../src/connection-manager';
import { EnhancedAGICommands } from '../src/enhanced-commands';
import { MockAGIContext } from '../src/mock-context';
import { AGICommandError, AGIConnectionError } from '../src/agi-errors';
import { AGIResponse, AGIResponseCode } from '../src/types';

describe('sending commands over a real socket', () => {
  let session: Session;

  afterEach(async () => {
    await session?.close();
  });

  describe('concurrent commands', () => {
    it('sends them one at a time and gives each its own response', async () => {
      session = await openSession();
      const all = Promise.all([
        session.context.getVariable('ONE'),
        session.context.getVariable('TWO'),
        session.context.getVariable('THREE')
      ]);

      // Only the first command is on the wire until it has been answered.
      await session.waitForLines(1);
      await sleep(30);
      expect(session.received()).toBe('GET VARIABLE ONE\n');

      session.asterisk.write('200 result=1 (1)\n');
      await session.waitForLines(2);
      session.asterisk.write('200 result=1 (2)\n');
      await session.waitForLines(3);
      session.asterisk.write('200 result=1 (3)\n');

      const responses = await all;
      expect(responses.map((response) => response.value)).toEqual(['1', '2', '3']);
      expect(responses.map((response) => response.command)).toEqual([
        'GET VARIABLE ONE', 'GET VARIABLE TWO', 'GET VARIABLE THREE'
      ]);
    });

    it('continues with the next command after one fails', async () => {
      session = await openSession();
      const first = session.context.sendCommand('BOGUS').catch((error) => error);
      const second = session.context.noop();

      await session.waitForLines(1);
      session.asterisk.write('510 Invalid or unknown command\n');
      await session.waitForLines(2);
      session.asterisk.write('200 result=0\n');

      expect((await first).code).toBe(510);
      expect((await second).code).toBe(200);
    });

    it('rejects queued commands when the connection closes', async () => {
      session = await openSession({ maxRetries: 0 });
      const first = session.context.noop().catch((error) => error);
      const second = session.context.noop().catch((error) => error);

      await session.waitForLines(1);
      session.asterisk.destroy();

      expect((await first).name).toBe('AGIConnectionError');
      expect((await second).name).toBe('AGIConnectionError');
      expect(session.received()).toBe('NOOP\n');
    });
  });

  describe('connection loss', () => {
    it('rejects the running command at once instead of waiting for a retry', async () => {
      session = await openSession({ maxRetries: 3, retryDelay: 3000 });
      const running = session.context.noop().catch((error) => error);

      await session.waitForLines(1);
      session.asterisk.destroy();

      const outcome = await Promise.race([running, sleep(1000).then(() => 'still waiting')]);
      expect(outcome.name).toBe('AGIConnectionError');
      expect(outcome.message).toBe('Connection closed unexpectedly');
    });
  });

  describe('timeouts', () => {
    it('does not send a timed out command again', async () => {
      session = await openSession({ commandTimeout: 60, maxRetries: 3, retryDelay: 10 });

      const error: any = await session.context.streamFile('long-prompt').catch((e) => e);
      expect(error.name).toBe('AGITimeoutError');

      await sleep(150);
      expect(session.received()).toBe('STREAM FILE "long-prompt" "#"\n');
    });

    it('does not hand the late response of a timed out command to the next command', async () => {
      session = await openSession({ commandTimeout: 60, maxRetries: 0 });
      const responses: any[] = [];
      session.context.on('response', (response) => responses.push(response));

      const first: any = await session.context.streamFile('long-prompt').catch((e) => e);
      expect(first.name).toBe('AGITimeoutError');

      const second = session.context.getVariable('FOO');
      await session.waitForLines(2);
      // Asterisk finishes the prompt, then answers the second command.
      session.asterisk.write('200 result=0 endpos=80000\n');
      session.asterisk.write('200 result=1 (bar)\n');

      const response = await second;
      expect(response.result).toBe('1');
      expect(response.value).toBe('bar');
      expect(responses.length).toBe(1);
    });
  });

  describe('errors after a command was sent', () => {
    for (const [what, line] of [
      ['an unparseable line', 'this is not an AGI response'],
      ['a line with an invalid response code', '042 result=0'],
      ['a timeout message', 'Connection timed out']
    ]) {
      it(`rejects the command without sending it again when ${what} arrives`, async () => {
        session = await openSession({ maxRetries: 3, retryDelay: 10 });
        session.context.on('error', () => { });
        const dial = session.context.exec('Dial', 'PJSIP/100').catch((error) => error);

        await session.waitForLines(1);
        session.asterisk.write(line + '\n');

        const error: any = await Promise.race([dial, sleep(1000).then(() => 'still waiting')]);
        expect(error).toBeInstanceOf(Error);
        await sleep(100);
        expect(session.received()).toBe('EXEC Dial PJSIP/100\n');

        // The context is still usable.
        const noop = session.context.noop();
        await session.waitForLines(2);
        session.asterisk.write('200 result=0\n');
        expect((await noop).code).toBe(200);
      });
    }

    // Asterisk has executed (or refused) a command it answers; sending the
    // command again would run it a second time.
    for (const line of [
      '400 Bad request',
      '410 Gone',
      '499 Whatever',
      '510 Invalid or unknown command',
      '520 Invalid command syntax.  Proper usage not available.'
    ]) {
      it(`rejects the command without sending it again when Asterisk answers "${line}"`, async () => {
        session = await openSession({ maxRetries: 3, retryDelay: 10 });
        const dial = session.context.exec('Dial', 'PJSIP/100').catch((error) => error);

        await session.waitForLines(1);
        session.asterisk.write(line + '\n');

        const error: any = await Promise.race([dial, sleep(1000).then(() => 'still waiting')]);
        expect(error).toBeInstanceOf(AGICommandError);
        expect(error.code).toBe(parseInt(line));
        await sleep(100);
        expect(session.received()).toBe('EXEC Dial PJSIP/100\n');
      });
    }

    it('names the response codes as res_agi.c sends them', () => {
      // "510 Invalid or unknown command", "511 Command Not Permitted on a
      // dead channel or intercept routine", "520 Invalid command syntax."
      expect(AGIResponseCode.SUCCESS).toBe(200);
      expect(AGIResponseCode.INVALID_OR_UNKNOWN_COMMAND).toBe(510);
      expect(AGIResponseCode.COMMAND_NOT_PERMITTED_ON_DEAD_CHANNEL).toBe(511);
      expect(AGIResponseCode.INVALID_COMMAND_SYNTAX).toBe(520);

      // Names kept from earlier versions
      expect(AGIResponseCode.COMMAND_NOT_PERMITTED).toBe(511);
      expect(AGIResponseCode.INVALID_COMMAND).toBe(510);
      expect(AGIResponseCode.UNKNOWN_COMMAND).toBe(510);
      expect(AGIResponseCode.USAGE_ERROR).toBe(520);

      // A code is named by its current name, not by a deprecated one
      expect(AGIResponseCode[510]).toBe('INVALID_OR_UNKNOWN_COMMAND');
      expect(AGIResponseCode[511]).toBe('COMMAND_NOT_PERMITTED_ON_DEAD_CHANNEL');
      expect(AGIResponseCode[520]).toBe('INVALID_COMMAND_SYNTAX');
    });

    it('sends a command again when writing it to the socket failed', async () => {
      session = await openSession({ maxRetries: 3, retryDelay: 10 });
      const conn = (session.context as any).conn;
      const write = conn.write.bind(conn);
      let failures = 0;
      conn.write = (data: any, callback: any) => {
        if (failures++ === 0) {
          callback(new Error('write failed'));
          return false;
        }
        return write(data, callback);
      };

      const noop = session.context.noop();
      await session.waitForLines(1);
      session.asterisk.write('200 result=0\n');

      expect((await noop).code).toBe(200);
      expect(session.received()).toBe('NOOP\n');
    });
  });

  describe('argument safety', () => {
    it('refuses a command containing a NUL character', async () => {
      session = await openSession();

      const error: any = await session.context.setVariable('FOO', 'x\0y').catch((e) => e);
      expect(error.name).toBe('AGIValidationError');
      const raw: any = await session.context.sendCommand('NOOP x\0y').catch((e) => e);
      expect(raw.name).toBe('AGIValidationError');
      const enhanced: any = await EnhancedAGICommands.setVariable(session.context, 'FOO', 'x\0y').catch((e) => e);
      expect(enhanced.name).toBe('AGIValidationError');

      // Nothing reached the socket, and the context is still usable.
      const promise = session.context.noop();
      await session.waitForLines(1);
      session.asterisk.write('200 result=0\n');
      await promise;
      expect(session.received()).toBe('NOOP\n');
    });

    it('refuses a command containing a line break', async () => {
      session = await openSession();

      for (const value of ['x\nEXEC System "rm -rf /"', 'x\r\nHANGUP', 'x\rHANGUP']) {
        const error: any = await session.context.setVariable('FOO', value).catch((e) => e);
        expect(error.name).toBe('AGIValidationError');
        const raw: any = await session.context.sendCommand(`NOOP ${value}`).catch((e) => e);
        expect(raw.name).toBe('AGIValidationError');
        const enhanced: any = await EnhancedAGICommands.setVariable(session.context, 'FOO', value).catch((e) => e);
        expect(enhanced.name).toBe('AGIValidationError');
      }

      // Nothing reached the socket, and the context is still usable.
      const promise = session.context.noop();
      await session.waitForLines(1);
      session.asterisk.write('200 result=0\n');
      await promise;
      expect(session.received()).toBe('NOOP\n');
    });

    it('escapes quotes and backslashes inside quoted arguments', async () => {
      session = await openSession();
      const answer = async (lines: number) => {
        await session.waitForLines(lines);
        session.asterisk.write('200 result=1\n');
      };

      const first = session.context.setVariable('FOO', 'say "hi" now');
      await answer(1);
      await first;
      const second = session.context.setVariable('FOO', 'C:\\dir\\');
      await answer(2);
      await second;
      const third = session.context.streamFile('my "file"', '#');
      await answer(3);
      await third;
      const fourth = EnhancedAGICommands.setVariable(session.context, 'FOO', 'a\\"b');
      await answer(4);
      await fourth;

      expect(session.received().split('\n').slice(0, 4)).toEqual([
        'SET VARIABLE FOO "say \\"hi\\" now"',
        'SET VARIABLE FOO "C:\\\\dir\\\\"',
        'STREAM FILE "my \\"file\\"" "#"',
        'SET VARIABLE FOO "a\\\\\\"b"'
      ]);
    });

    it('sends BEEP and s= keywords from the enhanced recordFile', async () => {
      session = await openSession();
      const first = EnhancedAGICommands.recordFile(session.context, 'msg');
      await session.waitForLines(1);
      session.asterisk.write('200 result=0 (timeout) endpos=100\n');
      await first;
      const second = EnhancedAGICommands.recordFile(session.context, 'msg', 'wav', '#', 5, 0, true, 3);
      await session.waitForLines(2);
      session.asterisk.write('200 result=0 (timeout) endpos=100\n');
      await second;

      expect(session.received()).toBe(
        'RECORD FILE "msg" wav "#" -1 0\n' +
        'RECORD FILE "msg" wav "#" 5000 0 BEEP s=3\n'
      );
    });

    it('leaves out optional arguments that were not given', async () => {
      session = await openSession();
      const first = session.context.getFullVariable('FOO', undefined);
      await session.waitForLines(1);
      session.asterisk.write('200 result=1 (x)\n');
      await first;

      expect(session.received()).toBe('GET FULL VARIABLE FOO\n');
    });

    it('keeps the place of an optional argument that is skipped in front of a given one', async () => {
      session = await openSession();
      const first = session.context.getData('enter-pin', undefined, 4);
      await session.waitForLines(1);
      session.asterisk.write('200 result=1234\n');
      await first;
      const second = session.context.controlStreamFile('welcome', undefined, 3000);
      await session.waitForLines(2);
      session.asterisk.write('200 result=0 endpos=100\n');
      await second;

      // Not "GET DATA enter-pin 4", which asks for a timeout of 4 ms
      expect(session.received()).toBe('GET DATA enter-pin "" 4\nCONTROL STREAM FILE welcome "" 3000\n');
    });

    it('keeps the place of an empty argument in front of a given one', async () => {
      session = await openSession();
      const first = session.context.databasePut('family', '', 'value');
      await session.waitForLines(1);
      session.asterisk.write('200 result=1\n');
      await first;
      const second = session.context.getFullVariable('', 'PJSIP/100-00000001');
      await session.waitForLines(2);
      session.asterisk.write('200 result=1 ()\n');
      await second;

      // Not "DATABASE PUT family  value", which Asterisk reads as two arguments
      expect(session.received()).toBe('DATABASE PUT family "" value\nGET FULL VARIABLE "" PJSIP/100-00000001\n');
    });

    it('sends the time zone of SAY DATETIME in its own place when no format is given', async () => {
      session = await openSession();
      const calls: Array<() => Promise<AGIResponse>> = [
        () => session.context.sayDateTime(1700000000),
        () => session.context.sayDateTime(1700000000, '#'),
        () => session.context.sayDateTime(1700000000, '#', 'Y'),
        () => session.context.sayDateTime(1700000000, '#', 'Y', 'Europe/Bucharest'),
        () => session.context.sayDateTime(1700000000, '#', undefined, 'Europe/Bucharest'),
        () => session.context.sayDateTime(1700000000, undefined, '', 'Europe/Bucharest'),
      ];
      for (const [index, call] of calls.entries()) {
        const pending = call();
        await session.waitForLines(index + 1);
        session.asterisk.write('200 result=0\n');
        await pending;
      }

      expect(session.received().split('\n')).toEqual([
        'SAY DATETIME 1700000000 ""',
        'SAY DATETIME 1700000000 "#"',
        'SAY DATETIME 1700000000 "#" Y',
        'SAY DATETIME 1700000000 "#" Y Europe/Bucharest',
        // Not '"#"  Europe/Bucharest', which makes the time zone the format.
        // Asterisk has no way to skip the format, so its default is sent.
        'SAY DATETIME 1700000000 "#" "ABdY \'digits/at\' IMp" Europe/Bucharest',
        'SAY DATETIME 1700000000 "" "ABdY \'digits/at\' IMp" Europe/Bucharest',
        '',
      ]);
    });

    it('always sends the escape digits of CONTROL STREAM FILE, which Asterisk requires', async () => {
      session = await openSession();
      const calls: Array<() => Promise<AGIResponse>> = [
        () => session.context.controlStreamFile('welcome'),
        () => session.context.controlStreamFile('welcome', ''),
        () => session.context.controlStreamFile('welcome', '', 2000),
        () => session.context.controlStreamFile('welcome', '#', undefined, '6'),
        () => session.context.controlStreamFile('welcome', '#', 3000, '6', '4', '5', 1000),
      ];
      for (const [index, call] of calls.entries()) {
        const pending = call();
        await session.waitForLines(index + 1);
        session.asterisk.write('200 result=0 endpos=100\n');
        await pending;
      }

      expect(session.received().split('\n')).toEqual([
        'CONTROL STREAM FILE welcome ""',
        'CONTROL STREAM FILE welcome ""',
        'CONTROL STREAM FILE welcome "" 2000',
        // skipms must be a number wherever it is sent: Asterisk's default
        'CONTROL STREAM FILE welcome # 3000 6',
        'CONTROL STREAM FILE welcome # 3000 6 4 5 1000',
        '',
      ]);
    });
  });

  describe('onEvent', () => {
    it('removes its listeners once the event has fired', async () => {
      session = await openSession();
      const context = session.context;
      const before = context.listenerCount('error');

      for (let i = 0; i < 20; i++) {
        const promise = context.onEvent('custom');
        context.emit('custom', i);
        expect(await promise).toBe(i);
      }

      expect(context.listenerCount('error')).toBe(before);
      expect(context.listenerCount('custom')).toBe(0);
    });

    it('removes its listeners when it times out', async () => {
      session = await openSession();
      const context = session.context;
      const before = context.listenerCount('error');

      const error: any = await context.onEvent('custom', 20).catch((e) => e);

      expect(error.name).toBe('AGITimeoutError');
      expect(context.listenerCount('error')).toBe(before);
      expect(context.listenerCount('custom')).toBe(0);
    });
  });
});

describe('AGIConnectionManager with real connections', () => {
  let session: Session;
  let manager: AGIConnectionManager | undefined;

  afterEach(async () => {
    manager?.destroy();
    manager = undefined;
    await session?.close();
  });

  it('closes a connection that has been idle for longer than the timeout', async () => {
    session = await openSession();
    manager = new AGIConnectionManager(10, 60, 20);
    const cleaned: string[][] = [];
    manager.on('connectionsCleanedUp', (ids: string[]) => cleaned.push(ids));
    const closed = new Promise<void>((resolve) => session.asterisk.on('close', () => resolve()));

    manager.addConnection('a', session.context);
    await closed;

    expect(cleaned).toEqual([['a']]);
    expect(manager.getConnection('a')).toBeUndefined();
    expect(manager.getStats().active).toBe(0);
  });

  it('keeps a connection that is in use and counts from its last activity', async () => {
    session = await openSession();
    manager = new AGIConnectionManager(10, 80, 20);
    manager.addConnection('a', session.context);

    // Commands keep the connection alive well past the timeout.
    for (let i = 1; i <= 4; i++) {
      const command = session.context.noop();
      await session.waitForLines(i);
      await sleep(40);
      session.asterisk.write('200 result=0\n');
      await command;
    }
    expect(manager.getConnection('a')).toBe(session.context);

    await sleep(200);
    expect(manager.getConnection('a')).toBeUndefined();
  });

  it('does not close a connection while a command is waiting for Asterisk', async () => {
    session = await openSession({ commandTimeout: 5000 });
    manager = new AGIConnectionManager(10, 40, 10);
    manager.addConnection('a', session.context);

    // A Dial takes as long as the call does.
    const dial = session.context.exec('Dial', 'PJSIP/200');
    await session.waitForLines(1);
    expect(manager.getStats().idle).toBe(0);
    await sleep(150);
    expect(manager.getConnection('a')).toBe(session.context);

    session.asterisk.write('200 result=0\n');
    await dial;
    expect(manager.getStats().idle).toBe(1);
  });

  it('reports how long Asterisk takes to answer', async () => {
    session = await openSession();
    manager = new AGIConnectionManager(10, 60000);
    manager.addConnection('a', session.context);
    expect(manager.getStats().averageResponseTime).toBe(0);

    for (let i = 1; i <= 2; i++) {
      const command = session.context.noop();
      await session.waitForLines(i);
      await sleep(50);
      session.asterisk.write('200 result=0\n');
      const response = await command;
      expect(response.duration).toBeGreaterThanOrEqual(45);
    }

    const average = manager.getStats().averageResponseTime;
    expect(average).toBeGreaterThanOrEqual(45);
    expect(average).toBeLessThan(1000);
  });

  it('closes an idle context that does not report its own activity', async () => {
    manager = new AGIConnectionManager(10, 40, 10);
    const context = new MockAGIContext();
    let closed = 0;
    context.close = async () => { closed++; context.emit('close'); };

    manager.addConnection('mock', context);
    await sleep(150);

    expect(closed).toBe(1);
    expect(manager.getConnection('mock')).toBeUndefined();
  });
});

describe('closing a context', () => {
  // Asterisk opens FastAGI connections; the library cannot open one again,
  // so the end of a call must not be announced as a reconnection.
  it('emits close and no reconnection events when Asterisk ends the call', async () => {
    const session = await openSession({ reconnectionDelay: 10 });
    const events: string[] = [];
    for (const event of ['close', 'reconnecting', 'reconnection-needed', 'connection-failed']) {
      session.context.on(event, () => events.push(event));
    }

    session.asterisk.end();
    await sleep(100);

    expect(events).toEqual(['close']);
    await session.close();
  });
});

describe('AGIServer over a real socket', () => {
  let server: AGIServer | undefined;

  const start = async (agiServer: AGIServer): Promise<number> => {
    server = agiServer;
    const listening = new Promise<void>((resolve) => (agiServer as any).server.once('listening', () => resolve()));
    agiServer.init();
    await listening;
    return (agiServer as any).server.address().port;
  };

  // Plays Asterisk: sends the variables and resolves when the server closes the connection.
  const call = (port: number): Promise<string> => new Promise((resolve, reject) => {
    let received = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(AGI_VARIABLES));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (received.endsWith('\n')) socket.write('200 result=0\n');
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
    setTimeout(() => { socket.destroy(); reject(new Error('The server did not close the connection')); }, 2000);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('runs a handler against a real connection', async () => {
    const port = await start(new AGIServer(async (context) => {
      const variables = await context.onEvent('variables');
      await context.answer();
      await context.setVariable('CHANNEL_SEEN', variables.agi_channel);
      await context.close();
    }, { port: 0, host: '127.0.0.1' }));

    expect(await call(port)).toBe('ANSWER\nSET VARIABLE CHANNEL_SEEN "PJSIP/100-00000001"\n');
  });

  it('closes the connection and keeps serving when an async handler rejects', async () => {
    const errors: Error[] = [];
    let calls = 0;
    const agiServer = new AGIServer(async (context) => {
      calls++;
      await context.onEvent('variables');
      if (calls === 1) throw new Error('handler bug');
      await context.noop();
      await context.close();
    }, { port: 0, host: '127.0.0.1' });
    agiServer.on('handlerError', (error: Error) => errors.push(error));
    const port = await start(agiServer);

    expect(await call(port)).toBe('');
    expect(errors.map((error) => error.message)).toEqual(['handler bug']);

    // The server is still alive for the next call.
    expect(await call(port)).toBe('NOOP\n');
  });

  it('closes the connection when a handler throws synchronously', async () => {
    const errors: Error[] = [];
    const agiServer = new AGIServer(() => { throw new Error('sync bug'); }, { port: 0, host: '127.0.0.1' });
    agiServer.on('handlerError', (error: Error) => errors.push(error));
    const port = await start(agiServer);

    expect(await call(port)).toBe('');
    expect(errors.map((error) => error.message)).toEqual(['sync bug']);
  });

  it('ends the calls in progress when it is closed and resolves when they are gone', async () => {
    const outcomes: unknown[] = [];
    const agiServer = new AGIServer(async (context) => {
      await context.onEvent('variables');
      // Two commands that Asterisk never answers: one running, one queued.
      const results = await Promise.allSettled([context.exec('Dial', 'PJSIP/200'), context.noop()]);
      outcomes.push(...results.map((result) => result.status === 'rejected' ? result.reason : result.value));
    }, { port: 0, host: '127.0.0.1', commandTimeout: 5000 });
    const port = await start(agiServer);

    const sockets = await Promise.all([1, 2].map(() => new Promise<Socket>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => socket.write(AGI_VARIABLES));
      socket.setEncoding('utf8');
      socket.on('error', () => { });
      socket.once('data', () => resolve(socket));
    })));
    const hungUp = Promise.all(sockets.map((socket) => new Promise<void>((resolve) => {
      socket.on('close', () => resolve());
      socket.resume();
    })));

    const started = Date.now();
    await agiServer.close();
    server = undefined;
    await hungUp;
    await sleep(10);

    expect(Date.now() - started).toBeLessThan(2000);
    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(AGIConnectionError);
    }
    expect((agiServer as any).contexts.size).toBe(0);

    // Nothing listens on the port any more.
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve(false); });
      socket.on('error', () => resolve(true));
    });
    expect(refused).toBe(true);
  });

  it('forgets a call once it has ended', async () => {
    const agiServer = new AGIServer(async (context) => {
      await context.onEvent('variables');
      await context.close();
    }, { port: 0, host: '127.0.0.1' });
    const port = await start(agiServer);

    await call(port);
    await call(port);
    await sleep(20);

    expect((agiServer as any).contexts.size).toBe(0);
  });

  it('can be closed twice, and before it was started', async () => {
    const agiServer = new AGIServer(() => { }, { port: 0, host: '127.0.0.1' });
    await agiServer.close();

    await start(agiServer);
    await agiServer.close();
    await agiServer.close();
  });

  it('can be started again after it was closed, and reports each close once', async () => {
    const agiServer = new AGIServer(async (context) => {
      await context.onEvent('variables');
      await context.noop();
      await context.close();
    }, { port: 0, host: '127.0.0.1', logger: () => { } });
    let closes = 0;
    agiServer.on('close', () => closes++);

    await start(agiServer);
    await agiServer.close();
    expect(closes).toBe(1);

    const port = await start(agiServer);
    expect(await call(port)).toBe('NOOP\n');
    await agiServer.close();

    expect(closes).toBe(2);
  });

  it('finishes a second close() no earlier than the first', async () => {
    const agiServer = new AGIServer(async (context) => {
      await context.onEvent('variables');
      await context.exec('Dial', 'PJSIP/200').catch(() => { });
    }, { port: 0, host: '127.0.0.1', commandTimeout: 5000, logger: () => { } });
    const port = await start(agiServer);

    // A call in progress, so that closing takes more than a moment
    const socket = connect(port, '127.0.0.1', () => socket.write(AGI_VARIABLES));
    socket.on('error', () => { });
    await new Promise<void>((resolve) => socket.once('data', () => resolve()));

    const order: string[] = [];
    let listeningAfterSecond: boolean | undefined;
    const first = agiServer.close().then(() => { order.push('first'); });
    const second = agiServer.close().then(() => {
      order.push('second');
      listeningAfterSecond = (agiServer as any).server.listening;
    });
    await Promise.all([first, second]);
    server = undefined;

    expect(order).toEqual(['first', 'second']);
    expect(listeningAfterSecond).toBe(false);

    // A close() after that starts over: the server may have been started again
    await start(agiServer);
    await agiServer.close();
    expect((agiServer as any).server.listening).toBe(false);
  });

  it('does not start to listen after being closed right after init()', async () => {
    const agiServer = new AGIServer(() => { }, { port: 0, host: 'localhost', logger: () => { } });
    server = agiServer;

    agiServer.init();
    await agiServer.close();
    await sleep(100);

    expect((agiServer as any).server.listening).toBe(false);
  });

  it('closes without raising an error when the start it interrupts fails', async () => {
    // The port is taken, so the server will fail to listen
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const port = (blocker.address() as { port: number }).port;

    try {
      // No 'error' listener: an error emitted now would be thrown
      const agiServer = new AGIServer(() => { }, { port, host: '127.0.0.1', logger: () => { } });
      agiServer.init();

      const outcome = await Promise.race([
        agiServer.close().then(() => 'closed'),
        sleep(500).then(() => 'still waiting'),
      ]);

      expect(outcome).toBe('closed');
      expect((agiServer as any).server.listening).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  describe('logger option', () => {
    const originalLog = console.log;
    const originalError = console.error;
    let printed: unknown[][];

    const captureConsole = () => {
      printed = [];
      console.log = (...args: unknown[]) => { printed.push(args); };
      console.error = (...args: unknown[]) => { printed.push(args); };
    };

    afterEach(() => {
      console.log = originalLog;
      console.error = originalError;
    });

    it('sends the server messages to a logger function instead of the console', async () => {
      const logged: unknown[][] = [];
      const agiServer = new AGIServer(() => { throw new Error('handler bug'); }, {
        port: 0, host: '127.0.0.1', logger: (message, data) => { logged.push([message, data]); }
      });
      captureConsole();

      const port = await start(agiServer);
      await sleep(10);
      await call(port);

      // The port that was bound, not the 0 that asked for any free port
      expect(port).toBeGreaterThan(0);
      expect(logged[0]).toEqual(['AGI server listening on', port]);
      expect(logged[1][0]).toBe('AGI handler failed:');
      expect((logged[1][1] as Error).message).toBe('handler bug');
      expect(printed.filter((args) => /listening|handler failed/.test(String(args[0])))).toEqual([]);
    });

    it('sends the messages of its contexts to the logger function as well', async () => {
      const logged: unknown[][] = [];
      const agiServer = new AGIServer(async (context) => {
        await context.onEvent('variables');
        await context.close();
      }, { port: 0, host: '127.0.0.1', logger: (message, data) => { logged.push([message, data]); } });
      const printed: unknown[][] = [];
      const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
      for (const name of ['log', 'info', 'warn', 'error'] as const) {
        console[name] = (...args: unknown[]) => { printed.push(args); };
      }

      try {
        const port = await start(agiServer);
        await call(port);
        await sleep(20);
      } finally {
        Object.assign(console, originals);
      }

      const variables = logged.find(([message]) => /variables/.test(String(message)));
      expect(variables).toBeDefined();
      expect(String(variables![0])).toMatch(/^INFO \[conn_\w+\] /);
      expect((variables![1] as any).channel).toBe('PJSIP/100-00000001');
      expect(printed).toEqual([]);
    });

    it('lets a context print to the console without a logger function', async () => {
      const printed: unknown[][] = [];
      const originalInfo = console.info;
      console.info = (...args: unknown[]) => { printed.push(args); };

      try {
        const session = await openSession({ logger: false });
        await session.close();
      } finally {
        console.info = originalInfo;
      }

      expect(printed.some((args) => /variables/.test(String(args[0])))).toBe(true);
    });

    it('prints to the console without a logger function', async () => {
      for (const logger of [undefined, false, true]) {
        const agiServer = new AGIServer(() => { }, { port: 0, host: '127.0.0.1', logger });
        captureConsole();

        const port = await start(agiServer);
        await sleep(10);
        await agiServer.close();

        expect(printed).toContainEqual(['AGI server listening on', port]);
      }
    });
  });

  it('passes command options on to its contexts', async () => {
    let seen: AGIContext | undefined;
    // Typing the argument as the exported class, as the README does, must compile.
    const handler = (context: AGIContext) => {
      seen = context;
      context.close();
    };
    const port = await start(new AGIServer(handler, {
      port: 0, host: '127.0.0.1', commandTimeout: 1234, maxRetries: 0, retryDelay: 7
    }));

    await call(port);

    expect((seen as any).commandTimeout).toBe(1234);
    expect((seen as any).maxRetries).toBe(0);
    expect((seen as any).retryDelay).toBe(7);
  });
});

describe('AGIConnectionManager', () => {
  it('stops its cleanup timer when destroyed', () => {
    const manager = new AGIConnectionManager(10, 1000);
    const timer = (manager as any).cleanupTimer;
    expect(timer.hasRef()).toBe(false);

    const original = globalThis.clearInterval;
    const cleared: unknown[] = [];
    globalThis.clearInterval = ((handle: unknown) => { cleared.push(handle); return original(handle as any); }) as any;
    try {
      manager.destroy();
    } finally {
      globalThis.clearInterval = original;
    }

    expect(cleared).toEqual([timer]);
  });

  it('tracks added and closed connections', async () => {
    const manager = new AGIConnectionManager(1, 1000);
    const context = new MockAGIContext();

    manager.addConnection('a', context);
    expect(manager.getStats().active).toBe(1);
    expect(() => manager.addConnection('b', new MockAGIContext())).toThrow('Maximum connections (1) reached');

    context.emit('close');
    expect(manager.getStats().active).toBe(0);
    expect(manager.getConnection('a')).toBeUndefined();
    manager.destroy();
  });

  it('counts a connection once when its id is given to another context', () => {
    const manager = new AGIConnectionManager(10, 1000);
    const former = new MockAGIContext();
    const current = new MockAGIContext();
    const removed: string[] = [];
    manager.on('connectionRemoved', (id: string) => removed.push(id));

    manager.addConnection('call', former);
    manager.addConnection('call', current);
    expect(manager.getStats().active).toBe(1);
    expect(removed).toEqual(['call']);

    // Adding the connection it already has changes nothing
    manager.addConnection('call', current);
    expect(manager.getStats().active).toBe(1);
    expect(manager.getStats().total).toBe(2);
    expect(current.listenerCount('close')).toBe(1);

    former.emit('close');
    expect(manager.getConnection('call')).toBe(current);
    current.emit('close');
    expect(manager.getStats().active).toBe(0);
    manager.destroy();
  });

  it('keeps a connection when a context that had its id before is closed', () => {
    const manager = new AGIConnectionManager(10, 1000);
    const former = new MockAGIContext();
    const current = new MockAGIContext();

    manager.addConnection('call', former);
    manager.removeConnection('call');
    manager.addConnection('call', current);
    former.emit('close');

    expect(manager.getConnection('call')).toBe(current);
    expect(manager.getStats().active).toBe(1);
    manager.destroy();
  });
});

describe('closing a context', () => {
  let session: Session;

  afterEach(async () => {
    await session?.close();
  });

  it('lets the connection manager forget a context that was closed locally', async () => {
    session = await openSession();
    const manager = new AGIConnectionManager(10, 1000);
    try {
      manager.addConnection('a', session.context);
      expect(manager.getStats().active).toBe(1);

      await session.context.close();
      await sleep(30);

      expect(manager.getConnection('a')).toBeUndefined();
      expect(manager.getAllConnections().size).toBe(0);
      expect(manager.getStats().active).toBe(0);
    } finally {
      manager.destroy();
    }
  });

  it('stays closed when resetConnection() is called after the connection has ended', async () => {
    for (const end of ['locally', 'by Asterisk']) {
      session = await openSession({ maxRetries: 2, retryDelay: 200 });
      const context = session.context;
      if (end === 'locally') {
        await context.close();
      } else {
        session.asterisk.end();
        await sleep(50);
      }

      context.resetConnection();

      // Not the retries of a command that cannot be written any more
      const started = Date.now();
      expect(await context.healthCheck()).toBe(false);
      await expect(context.noop()).rejects.toThrow('Connection is closed');
      expect(Date.now() - started).toBeLessThan(150);
      await session.close();
    }
  });

  it('keeps an open connection usable after resetConnection()', async () => {
    session = await openSession();

    session.context.resetConnection();
    const pending = session.context.noop();
    await session.waitForLines(1);
    session.asterisk.write('200 result=0\n');

    expect((await pending).result).toBe('0');
  });

  it('emits close once when closed locally', async () => {
    session = await openSession();
    let closes = 0;
    session.context.on('close', () => closes++);

    await session.context.close();
    await session.context.close();
    await sleep(30);

    expect(closes).toBe(1);
  });

  it('emits close once when Asterisk closed the connection first', async () => {
    session = await openSession();
    let closes = 0;
    const closed = new Promise<void>((resolve) => session.context.on('close', () => { closes++; resolve(); }));

    session.asterisk.destroy();
    await closed;
    await session.context.close();
    await sleep(30);

    expect(closes).toBe(1);
  });
});

describe('MockAGIContext', () => {
  it('refuses a command containing a line break, like the real context', async () => {
    const context = new MockAGIContext();
    const error: any = await context.setVariable('FOO', 'x\nHANGUP').catch((e) => e);
    expect(error.name).toBe('AGIValidationError');
  });

  it('refuses a command containing a NUL character, like the real context', async () => {
    const context = new MockAGIContext();
    const error: any = await context.setVariable('FOO', 'x\0y').catch((e) => e);
    expect(error.name).toBe('AGIValidationError');
  });

  it('lets a subclass replace a command method', async () => {
    class ScriptedContext extends MockAGIContext {
      async getData(_filename: string): Promise<AGIResponse> {
        return { code: 200, result: '4321' };
      }
    }

    const context = new ScriptedContext();

    expect((await context.getData('enter-pin')).result).toBe('4321');
    expect((await context.getVariable('FOO')).command).toBe('GET VARIABLE FOO');
  });

  it('answers commands with mock responses', async () => {
    const context = new MockAGIContext();
    const response = await context.getVariable('FOO');
    expect(response.code).toBe(200);
    expect(response.value).toBe('mock_value');
    expect(response.command).toBe('GET VARIABLE FOO');
  });
});
