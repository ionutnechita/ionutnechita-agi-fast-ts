import { describe, it, expect, afterEach } from 'bun:test';
import { openSession, Session, sleep } from './helpers';
import { EnhancedAGICommands } from '../src/enhanced-commands';
import { MockAGIContext } from '../src/mock-context';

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

  describe('argument safety', () => {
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

    it('leaves out optional arguments that were not given', async () => {
      session = await openSession();
      const first = session.context.getFullVariable('FOO', undefined);
      await session.waitForLines(1);
      session.asterisk.write('200 result=1 (x)\n');
      await first;

      expect(session.received()).toBe('GET FULL VARIABLE FOO\n');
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

describe('MockAGIContext', () => {
  it('refuses a command containing a line break, like the real context', async () => {
    const context = new MockAGIContext();
    const error: any = await context.setVariable('FOO', 'x\nHANGUP').catch((e) => e);
    expect(error.name).toBe('AGIValidationError');
  });

  it('answers commands with mock responses', async () => {
    const context = new MockAGIContext();
    const response = await context.getVariable('FOO');
    expect(response.code).toBe(200);
    expect(response.value).toBe('mock_value');
    expect(response.command).toBe('GET VARIABLE FOO');
  });
});
