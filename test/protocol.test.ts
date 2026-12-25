import { describe, it, expect, afterEach } from 'bun:test';
import { openSession, Session, sleep } from './helpers';

describe('AGI protocol over a real socket', () => {
  let session: Session;

  afterEach(async () => {
    await session?.close();
  });

  describe('response framing', () => {
    it('reassembles a response split across TCP chunks', async () => {
      session = await openSession();
      const promise = session.context.getVariable('FOO');
      await session.waitForLines(1);

      for (const chunk of ['20', '0 resu', 'lt=1 (some', ' value)', '\n']) {
        session.asterisk.write(chunk);
        await sleep(10);
      }

      const response = await promise;
      expect(response.code).toBe(200);
      expect(response.result).toBe('1');
      expect(response.value).toBe('some value');
    });

    it('does not act on a line before its newline has arrived', async () => {
      session = await openSession();
      const responses: any[] = [];
      session.context.on('response', (response) => responses.push(response));

      const first = session.context.noop();
      await session.waitForLines(1);
      // The first response is complete, the second one is cut in the middle.
      session.asterisk.write('200 result=0\n200 resu');
      await first;

      const second = session.context.getVariable('FOO');
      await session.waitForLines(2);
      session.asterisk.write('lt=1 (bar)\n');

      expect((await second).value).toBe('bar');
      expect(responses.map((response) => response.result)).toEqual(['0', '1']);
    });

    it('accepts CRLF line endings', async () => {
      session = await openSession();
      const promise = session.context.noop();
      await session.waitForLines(1);
      session.asterisk.write('200 result=0\r\n');

      expect((await promise).result).toBe('0');
    });

    it('handles a very long response line', async () => {
      session = await openSession();
      const value = 'x'.repeat(200000);
      const promise = session.context.getVariable('BIG');
      await session.waitForLines(1);
      session.asterisk.write(`200 result=1 (${value})\n`);

      expect((await promise).value).toBe(value);
    });

    it('drops a connection that sends an endless line', async () => {
      session = await openSession();
      const errors: Error[] = [];
      session.context.on('error', (error) => errors.push(error));
      const closed = new Promise<void>((resolve) => session.asterisk.once('close', () => resolve()));

      const promise = session.context.noop();
      promise.catch(() => { });
      await session.waitForLines(1);
      const chunk = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 6 && !session.asterisk.destroyed; i++) {
        session.asterisk.write(chunk);
        await sleep(10);
      }

      await closed;
      await expect(promise).rejects.toThrow();
      expect(errors.some((error) => /too long|exceed/i.test(error.message))).toBe(true);
    });
  });

  describe('response parsing', () => {
    const respond = async (line: string) => {
      session = await openSession();
      const promise = session.context.sendCommand('TEST');
      await session.waitForLines(1);
      session.asterisk.write(line + '\n');
      return promise;
    };

    it('parses a failure result', async () => {
      const response = await respond('200 result=-1');
      expect(response.result).toBe('-1');
      expect(response.value).toBeUndefined();
    });

    it('separates the result from the playback position', async () => {
      const response = await respond('200 result=0 endpos=12345');
      expect(response.result).toBe('0');
      expect(response.endpos).toBe(12345);
      expect(response.value).toBeUndefined();
    });

    it('parses a result with a value and a playback position', async () => {
      const response = await respond('200 result=1 (timeout) endpos=8000');
      expect(response.result).toBe('1');
      expect(response.value).toBe('timeout');
      expect(response.endpos).toBe(8000);
    });

    it('keeps spaces and parentheses inside a variable value', async () => {
      const response = await respond('200 result=1 (John (the "boss") Smith )');
      expect(response.result).toBe('1');
      expect(response.value).toBe('John (the "boss") Smith ');
    });

    it('keeps a closing parenthesis and "endpos=" inside a variable value', async () => {
      const response = await respond('200 result=1 (a) endpos=5 (b)');
      expect(response.value).toBe('a) endpos=5 (b');
      expect(response.endpos).toBeUndefined();
    });

    it('parses a value containing parentheses that is followed by a playback position', async () => {
      const response = await respond('200 result=1 (some (text) here) endpos=1234');
      expect(response.result).toBe('1');
      expect(response.value).toBe('some (text) here');
      expect(response.endpos).toBe(1234);
    });

    it('parses a speech result whose text contains parentheses', async () => {
      const response = await respond(
        '200 result=1 (speech) endpos=1234 results=1 score0=950 text0="call (the) office" grammar0=names'
      );
      expect(response.result).toBe('1');
      expect(response.value).toBe('speech');
      expect(response.endpos).toBe(1234);
    });

    it('parses a speech result that ends with a parenthesis', async () => {
      const response = await respond(
        '200 result=1 (speech) endpos=1234 results=1 score0=950 text0="call (the) office" grammar0=names(en)'
      );
      expect(response.value).toBe('speech');
      expect(response.endpos).toBe(1234);
    });

    it('parses a speech result without matches', async () => {
      const response = await respond('200 result=1 (speech) endpos=1234 results=0 ');
      expect(response.value).toBe('speech');
      expect(response.endpos).toBe(1234);
    });

    it('parses a speech result that was interrupted by a digit', async () => {
      const response = await respond('200 result=1 (digit) digit=5 endpos=1234');
      expect(response.value).toBe('digit');
      expect(response.endpos).toBe(1234);
    });

    it('reports an empty variable value as an empty string', async () => {
      const response = await respond('200 result=1 ()');
      expect(response.result).toBe('1');
      expect(response.value).toBe('');
    });

    it('parses a digit result with a timeout marker', async () => {
      const response = await respond('200 result=1234 (timeout)');
      expect(response.result).toBe('1234');
      expect(response.value).toBe('timeout');
    });

    it('rejects with the code and message of a 510 response', async () => {
      const error: any = await respond('510 Invalid or unknown command').catch((e) => e);
      expect(error.name).toBe('AGICommandError');
      expect(error.code).toBe(510);
      expect(error.message).toContain('Invalid or unknown command');
    });

    it('reads a multi-line 520 usage block as one response', async () => {
      session = await openSession();
      const errors: Error[] = [];
      const responses: any[] = [];
      session.context.on('error', (error) => errors.push(error));
      session.context.on('response', (response) => responses.push(response));

      const first = session.context.sendCommand('GET VARIABLE');
      await session.waitForLines(1);
      session.asterisk.write(
        '520-Invalid command syntax.  Proper usage follows:\n' +
        'Usage: GET VARIABLE <variablename>\n' +
        '  Returns 0 if <variablename> is not set.\n' +
        '520 End of proposed usage.\n'
      );

      const error: any = await first.catch((e) => e);
      expect(error.name).toBe('AGICommandError');
      expect(error.code).toBe(520);
      expect(error.message).toContain('Invalid command syntax');
      expect(error.details.response.usage).toContain('Usage: GET VARIABLE <variablename>');
      expect(error.details.response.usage).toContain('Returns 0 if <variablename> is not set.');

      // The block was consumed as a whole: the next command gets its own response.
      const second = session.context.noop();
      await session.waitForLines(2);
      session.asterisk.write('200 result=0\n');
      expect((await second).code).toBe(200);

      expect(errors).toEqual([]);
      expect(responses.map((response) => response.code)).toEqual([520, 200]);
    });
  });

  describe('hangup', () => {
    it('emits hangup and still completes the running command', async () => {
      session = await openSession();
      let hangups = 0;
      session.context.on('hangup', () => hangups++);

      const promise = session.context.streamFile('welcome');
      await session.waitForLines(1);
      session.asterisk.write('HANGUP\n');
      session.asterisk.write('200 result=-1 endpos=4000\n');

      const response = await promise;
      expect(hangups).toBe(1);
      expect(response.result).toBe('-1');
    });

    it('rejects the running command when Asterisk closes the connection', async () => {
      session = await openSession({ maxRetries: 0 });
      const promise = session.context.streamFile('welcome');
      await session.waitForLines(1);
      session.asterisk.destroy();

      const error: any = await promise.catch((e) => e);
      expect(error.name).toBe('AGIConnectionError');
      await expect(session.context.noop()).rejects.toThrow('Connection is closed');
    });
  });

  describe('robustness', () => {
    it('does not throw when garbage arrives and nobody listens for errors', async () => {
      session = await openSession();
      session.asterisk.write('this is not an AGI response\n');
      await sleep(50);

      // The context survived and still works.
      const promise = session.context.noop();
      await session.waitForLines(1);
      session.asterisk.write('200 result=0\n');
      expect((await promise).code).toBe(200);
    });

    it('still emits errors to listeners', async () => {
      session = await openSession();
      const errors: any[] = [];
      session.context.on('error', (error) => errors.push(error));
      session.asterisk.write('this is not an AGI response\n');
      await sleep(50);

      expect(errors.length).toBe(1);
      expect(errors[0].name).toBe('AGIError');
    });
  });
});
