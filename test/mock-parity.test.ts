import { describe, it, expect } from 'bun:test';
import { AGIContext } from '../src/agi-context';
import { MockAGIContext } from '../src/mock-context';
import { agiCommands } from '../src/commands';
import { AGIResponse } from '../src/types';
import { MemoryStream } from './memory-stream';

// Argument lists to try for every command method: the fewest arguments the
// method accepts, all of them, and values that need quoting or escaping.
const SAMPLES: Record<string, any[][]> = {
  answer: [[]],
  hangup: [[]],
  noop: [[]],
  asyncAGIBreak: [[]],
  getVariable: [['CALLERID(num)']],
  getFullVariable: [['${EXTEN}'], ['${EXTEN}', 'PJSIP/100-00000001']],
  setVariable: [['NAME', 'John "the boss" Smith'], ['PATH', 'C:\\temp'], ['EMPTY', '']],
  streamFile: [['welcome'], ['dir/my prompt', '0123456789*#'], ['beep', '']],
  controlStreamFile: [['welcome'], ['welcome', '#', 3000, '6', '4', '5', 1000]],
  recordFile: [['rec'], ['rec', 'gsm', '#', 5000], ['rec', 'wav', '0', -1, 8000, true, 3], ['rec', 'wav', '#', 5000, undefined, false, 0]],
  sayNumber: [[42], [42, '12']],
  sayAlpha: [['abc'], ['abc', '#']],
  sayDate: [[1700000000], [1700000000, '*']],
  sayTime: [[1700000000], [1700000000, '*']],
  sayDateTime: [[1700000000], [1700000000, '#', 'ABdY', 'Europe/Bucharest']],
  sayDigits: [['1234'], ['1234', '#']],
  sayPhonetic: [['abc'], ['abc', '#']],
  getData: [['enter-pin'], ['enter-pin', 5000, 4]],
  getOption: [['menu'], ['menu', '123', 3000]],
  waitForDigit: [[5000]],
  receiveChar: [[2000]],
  receiveText: [[2000]],
  channelStatus: [[], ['PJSIP/100-00000001']],
  setAutoHangup: [[30]],
  setCallerID: [['"John" <100>']],
  setContext: [['from-internal']],
  setExtension: [['100']],
  setPriority: [[1]],
  setMusic: [[true], [false]],
  databaseGet: [['cidname', '100']],
  databasePut: [['cidname', '100', 'John']],
  databaseDel: [['cidname', '100']],
  databaseDelTree: [['cidname'], ['cidname', 'office']],
  speechCreate: [['lumenvox']],
  speechDestroy: [[]],
  speechLoadGrammar: [['digits', '/var/lib/grammar/digits.gram']],
  speechUnloadGrammar: [['digits']],
  speechActivateGrammar: [['digits']],
  speechDeactivateGrammar: [['digits']],
  speechSet: [['confidence', '80']],
  speechRecognize: [['say-digits', 5000], ['say-digits', 5000, 800]],
  exec: [['Playback'], ['Playback', 'welcome'], ['Dial', 'PJSIP/200', '30', 'tT']],
  sendImage: [['logo']],
  sendText: [['Hello "world"']],
  verbose: [['starting'], ['say "hi"', 3]],
  tddMode: [[true], [false]],
  gosub: [['sub-context', 's', 1], ['sub-context', 's', 1, 'a,b']],
  dial: [['PJSIP/200', 30, 'tT'], ['PJSIP/200&PJSIP/201', 0, '']],
};

// Both contexts hand the finished command line to sendCommand(); recording
// it there shows what would go on the wire without needing a peer.
const record = (context: { sendCommand: (command: string) => Promise<AGIResponse> }): string[] => {
  const lines: string[] = [];
  context.sendCommand = async (command: string) => {
    lines.push(command);
    return { code: 200, result: '0' };
  };
  return lines;
};

describe('MockAGIContext and AGIContext', () => {
  const methods = [...agiCommands.map((command) => command.name), 'dial'];

  it('has sample arguments for every command method', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...methods].sort());
  });

  for (const method of methods) {
    it(`${method}() sends the same line from both`, async () => {
      const real = new AGIContext(new MemoryStream() as any, { debug: false });
      const mock = new MockAGIContext();
      const realLines = record(real);
      const mockLines = record(mock);

      for (const args of SAMPLES[method] ?? []) {
        await (real as any)[method](...args);
        await (mock as any)[method](...args);
      }

      expect(realLines.length).toBe((SAMPLES[method] ?? []).length);
      expect(mockLines).toEqual(realLines);
    });
  }

  it('the mock reports the line it was given in its response', async () => {
    const mock = new MockAGIContext();
    const response = await mock.streamFile('welcome');
    expect(response.command).toBe('STREAM FILE "welcome" "#"');
  });
});
