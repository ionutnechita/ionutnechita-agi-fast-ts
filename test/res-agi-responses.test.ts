import { describe, it, expect, afterAll, beforeAll } from 'bun:test';
import { openSession, Session, sleep } from './helpers';

/**
 * Every response line Asterisk can write to an AGI script, taken from the
 * format strings of the ast_agi_send() calls in res/res_agi.c (Asterisk
 * master, December 2026). The comment in front of each group quotes the
 * format string.
 */
interface Expected {
  result: string;
  value?: string;
  endpos?: number;
}

const RESPONSES: Array<[line: string, expected: Expected]> = [
  // "200 result=0\n", "200 result=1\n", "200 result=-1\n"
  ['200 result=0', { result: '0' }],
  ['200 result=1', { result: '1' }],
  ['200 result=-1', { result: '-1' }],
  // "200 result=%d\n" (a digit as its ASCII code), "200 result=%u\n" (channel state), "200 result=%c\n"
  ['200 result=49', { result: '49' }],
  ['200 result=6', { result: '6' }],
  // "200 result=%d endpos=%ld\n", "200 result=-1 endpos=%ld\n", "200 result=0 endpos=%ld\n"
  ['200 result=0 endpos=16000', { result: '0', endpos: 16000 }],
  ['200 result=35 endpos=4500', { result: '35', endpos: 4500 }],
  ['200 result=-1 endpos=0', { result: '-1', endpos: 0 }],
  // GET DATA: "200 result=%s\n" and "200 result=%s (timeout)\n"; the digits may be empty
  ['200 result=1234', { result: '1234' }],
  ['200 result=12*3', { result: '12*3' }],
  ['200 result=', { result: '' }],
  ['200 result=12 (timeout)', { result: '12', value: 'timeout' }],
  ['200 result= (timeout)', { result: '', value: 'timeout' }],
  // "200 result=%d (writefile)\n", "200 result=%d (timeout)\n", "200 result=%d (hangup)\n"
  ['200 result=-1 (writefile)', { result: '-1', value: 'writefile' }],
  ['200 result=0 (timeout)', { result: '0', value: 'timeout' }],
  ['200 result=-1 (hangup)', { result: '-1', value: 'hangup' }],
  // RECORD FILE: "200 result=%d (<reason>) endpos=%ld\n"
  ['200 result=-1 (waitfor) endpos=800', { result: '-1', value: 'waitfor', endpos: 800 }],
  ['200 result=0 (timeout) endpos=8000', { result: '0', value: 'timeout', endpos: 8000 }],
  ['200 result=-1 (randomerror) endpos=8000', { result: '-1', value: 'randomerror', endpos: 8000 }],
  ['200 result=-1 (hangup) endpos=8000', { result: '-1', value: 'hangup', endpos: 8000 }],
  ['200 result=35 (dtmf) endpos=8000', { result: '35', value: 'dtmf', endpos: 8000 }],
  // SPEECH RECOGNIZE: "200 result=1 (speech) endpos=%ld results=%d %s\n" with
  // "score%d=%d text%d=\"%s\" grammar%d=%s" for each result
  ['200 result=1 (speech) endpos=9000 results=0 ', { result: '1', value: 'speech', endpos: 9000 }],
  ['200 result=1 (speech) endpos=9000 results=1 score0=900 text0="hello" grammar0=main',
    { result: '1', value: 'speech', endpos: 9000 }],
  ['200 result=1 (speech) endpos=9000 results=2 score0=900 text0="call (bob)" grammar0=names score1=400 text1="call rob" grammar1=names',
    { result: '1', value: 'speech', endpos: 9000 }],
  // "200 result=1 (digit) digit=%c endpos=%ld\n"
  ['200 result=1 (digit) digit=5 endpos=9000', { result: '1', value: 'digit', endpos: 9000 }],
  ['200 result=1 (digit) digit=# endpos=9000', { result: '1', value: 'digit', endpos: 9000 }],
  ['200 result=1 (digit) digit=* endpos=9000', { result: '1', value: 'digit', endpos: 9000 }],
  // "200 result=1 (%s) endpos=%ld\n" with the reason "hangup" or "timeout"
  ['200 result=1 (hangup) endpos=9000', { result: '1', value: 'hangup', endpos: 9000 }],
  ['200 result=1 (timeout) endpos=9000', { result: '1', value: 'timeout', endpos: 9000 }],
  // GET VARIABLE, GET FULL VARIABLE, DATABASE GET, RECEIVE TEXT: "200 result=1 (%s)\n" with any text
  ['200 result=1 (value)', { result: '1', value: 'value' }],
  ['200 result=1 ()', { result: '1', value: '' }],
  ['200 result=1 ( padded )', { result: '1', value: ' padded ' }],
  ['200 result=1 (SIP/100-0001 (Up))', { result: '1', value: 'SIP/100-0001 (Up)' }],
  ['200 result=1 ())', { result: '1', value: ')' }],
  ['200 result=1 (()', { result: '1', value: '(' }],
  ['200 result=1 (a) (b)', { result: '1', value: 'a) (b' }],
  ['200 result=1 (endpos=5)', { result: '1', value: 'endpos=5' }],
  ['200 result=1 (x endpos=5)', { result: '1', value: 'x endpos=5' }],
  ['200 result=1 (result=0)', { result: '1', value: 'result=0' }],
  ['200 result=1 (200 result=0)', { result: '1', value: '200 result=0' }],
  ['200 result=1 ("quoted" \\ text)', { result: '1', value: '"quoted" \\ text' }],
  ['200 result=1 (timeout)', { result: '1', value: 'timeout' }],
];

describe('every response form in res/res_agi.c', () => {
  let session: Session;

  beforeAll(async () => {
    session = await openSession();
  });

  afterAll(async () => {
    await session?.close();
  });

  let sent = 0;
  const respond = async (text: string) => {
    const promise = session.context.sendCommand('TEST');
    // Rejections are examined by the caller
    promise.catch(() => { });
    await session.waitForLines(++sent);
    session.asterisk.write(text);
    return promise;
  };

  for (const [line, expected] of RESPONSES) {
    it(`parses ${JSON.stringify(line)}`, async () => {
      const response = await respond(line + '\n');

      expect({
        code: response.code,
        result: response.result,
        value: response.value,
        endpos: response.endpos
      }).toEqual({ code: 200, result: expected.result, value: expected.value, endpos: expected.endpos });
    });
  }

  // "%d %s\n" with 510 and "Invalid or unknown command"
  it('rejects with 510 for an unknown command', async () => {
    const error: any = await respond('510 Invalid or unknown command\n').catch((e) => e);
    expect(error.code).toBe(510);
    expect(error.message).toContain('Invalid or unknown command');
  });

  // "%d %s\n" with 511 and the dead channel text
  it('resolves a 511 on a dead channel and flags it', async () => {
    const response = await respond('511 Command Not Permitted on a dead channel or intercept routine\n');
    expect(response.code).toBe(511);
    expect(response.isDeadChannel).toBe(true);
    expect(response.result).toBe('Command Not Permitted on a dead channel or intercept routine');
  });

  // "520 Invalid command syntax.  Proper usage not available.\n"
  it('rejects with 520 when there is no usage text', async () => {
    const error: any = await respond('520 Invalid command syntax.  Proper usage not available.\n').catch((e) => e);
    expect(error.code).toBe(520);
    expect(error.message).toContain('Invalid command syntax.  Proper usage not available.');
  });

  // "520-Invalid command syntax.  Proper usage follows:\n", "%s\n" with the
  // usage text, "520 End of proper usage.\n"
  it('rejects with 520 and the usage text of a multi-line response', async () => {
    const error: any = await respond(
      '520-Invalid command syntax.  Proper usage follows:\n' +
      'Usage: STREAM FILE <filename> <escape digits> [sample offset]\n' +
      '\n' +
      '200 result=0 is what success looks like (see also the 520 code).\n' +
      '520 End of proper usage.\n'
    ).catch((e) => e);
    expect(error.code).toBe(520);
    expect(error.message).toContain('Invalid command syntax.  Proper usage follows:');
    expect(error.details.response.usage).toBe(
      'Usage: STREAM FILE <filename> <escape digits> [sample offset]\n' +
      '200 result=0 is what success looks like (see also the 520 code).'
    );
  });

  it('is still in step after all of the above', async () => {
    const response = await respond('200 result=0\n');
    expect(response.result).toBe('0');
  });

  // "HANGUP\n" is sent out of band when the channel hangs up; it answers no command
  it('reports HANGUP as an event, not as the response to a command', async () => {
    let hangups = 0;
    session.context.on('hangup', () => hangups++);

    const promise = respond('HANGUP\n');
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    await sleep(30);

    expect(hangups).toBe(1);
    expect(settled).toBe(false);

    session.asterisk.write('200 result=-1\n');
    expect((await promise).result).toBe('-1');
  });
});
