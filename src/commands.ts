import { AGICommand, AGIParameterRule } from './types.js';

/**
 * Wraps a value in double quotes for use as one AGI command argument.
 * Asterisk treats a backslash as an escape character and a double quote as
 * the end of the argument, so both are escaped; otherwise a value containing
 * a quote would be split into several arguments.
 */
export const quoteArgument = (value: string): string =>
  `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// SET MUSIC and TDD MODE take the words "on" and "off" (TDD MODE also "mate"
// and "tdd"); Asterisk does not understand "true" and "false".
const onOffArgument = (value: string): string =>
  value === 'true' ? 'on' : value === 'false' ? 'off' : value;

// RECORD FILE <filename> <format> <escape_digits> <timeout> [offset_samples] [BEEP] [s=silence]
// Asterisk treats any trailing argument that is neither a number nor
// "s=<seconds>" as a request for a beep, so the optional arguments are only
// sent when they apply.
const recordFileArguments = (args: any[]): string[] => {
  const [filename, format, escapeDigits, timeout, offsetSamples, beep, silence] = args;
  const given = (value: any) => value !== undefined && value !== null && value !== '';

  const result = [
    String(filename),
    given(format) ? String(format) : 'wav',
    // An empty string is a value here: no digit ends the recording
    quoteArgument(escapeDigits !== undefined && escapeDigits !== null ? String(escapeDigits) : '#'),
    given(timeout) ? String(timeout) : '-1',
  ];
  if (given(offsetSamples)) result.push(String(offsetSamples));
  if (beep && beep !== 'false') result.push('BEEP');
  if (Number(silence) > 0) result.push(`s=${Number(silence)}`);
  return result;
};

// CONTROL STREAM FILE <filename> <escape_digits> [skipms] [ffchar] [rewchr] [pausechr] [offsetms]
// Asterisk answers with a usage error when the escape digits are missing
// (an empty argument means none) or when skipms is not a number, so those
// two are always sent where their position is needed. The digits are sent
// as given, as before.
const controlStreamFileArguments = (args: any[]): string[] => {
  const given = (value: any) => value !== undefined && value !== null && value !== '';
  const [filename, escapeDigits, ...optional] = args.slice(0, 7);

  let count = optional.length;
  while (count > 0 && !given(optional[count - 1])) count--;

  return [
    String(filename),
    given(escapeDigits) ? String(escapeDigits) : '""',
    ...optional.slice(0, count).map((value, index) =>
      // The first of them is skipms; 3000 is what Asterisk uses without it
      given(value) ? String(value) : index === 0 ? '3000' : '""'),
  ];
};

// SAY DATETIME <time> <escape_digits> [format] [timezone]
// Asterisk tells the format and the time zone apart by their position and
// has no way to skip the format: an empty one is an empty format, which says
// nothing. When only the time zone is given, the format Asterisk documents
// as its default is sent in front of it. A format that is given is sent as
// given, as before.
const DEFAULT_DATETIME_FORMAT = "ABdY 'digits/at' IMp";

const sayDateTimeArguments = (args: any[]): string[] => {
  const given = (value: any) => value !== undefined && value !== null && value !== '';
  const [datetime, escapeDigits, format, timezone] = args;

  const result = [
    String(datetime),
    quoteArgument(escapeDigits !== undefined && escapeDigits !== null ? String(escapeDigits) : ''),
  ];
  if (given(format)) {
    result.push(String(format));
  } else if (given(timezone)) {
    result.push(quoteArgument(DEFAULT_DATETIME_FORMAT));
  }
  if (given(timezone)) result.push(String(timezone));
  return result;
};

export const agiCommands: AGICommand[] = [
  {
    name: 'exec',
    command: 'EXEC',
    params: 10,
  },
  {
    name: 'databaseDel',
    command: 'DATABASE DEL',
    params: 2,
  },
  {
    name: 'databaseDelTree',
    command: 'DATABASE DELTREE',
    params: 2,
  },
  {
    name: 'databaseGet',
    command: 'DATABASE GET',
    params: 2,
  },
  {
    name: 'databasePut',
    command: 'DATABASE PUT',
    params: 3,
  },
  {
    name: 'speechCreate',
    command: 'SPEECH CREATE',
    params: 1,
  },
  {
    name: 'speechDestroy',
    command: 'SPEECH DESTROY',
    params: 0,
  },
  {
    name: 'speechActivateGrammar',
    command: 'SPEECH ACTIVATE GRAMMAR',
    params: 1,
  },
  {
    name: 'speechDeactivateGrammar',
    command: 'SPEECH DEACTIVATE GRAMMAR',
    params: 1,
  },
  {
    name: 'speechLoadGrammar',
    command: 'SPEECH LOAD GRAMMAR',
    params: 2,
  },
  {
    name: 'speechUnloadGrammar',
    command: 'SPEECH UNLOAD GRAMMAR',
    params: 1,
  },
  {
    name: 'speechSet',
    command: 'SPEECH SET',
    params: 2,
  },
  {
    name: 'speechRecognize',
    command: 'SPEECH RECOGNIZE',
    params: 3,
  },
  {
    name: 'getVariable',
    command: 'GET VARIABLE',
    params: 1,
  },
  {
    name: 'getFullVariable',
    command: 'GET FULL VARIABLE',
    params: 2,
  },
  {
    name: 'getData',
    command: 'GET DATA',
    params: 3,
  },
  {
    name: 'getOption',
    command: 'GET OPTION',
    params: 3,
    paramRules: [
      null,
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'receiveChar',
    command: 'RECEIVE CHAR',
    params: 1,
  },
  {
    name: 'receiveText',
    command: 'RECEIVE TEXT',
    params: 1,
  },
  {
    name: 'setAutoHangup',
    command: 'SET AUTOHANGUP',
    params: 1,
  },
  {
    name: 'setCallerID',
    command: 'SET CALLERID',
    params: 1,
  },
  {
    name: 'setContext',
    command: 'SET CONTEXT',
    params: 1,
  },
  {
    name: 'setExtension',
    command: 'SET EXTENSION',
    params: 1,
  },
  {
    name: 'setPriority',
    command: 'SET PRIORITY',
    params: 1,
  },
  {
    name: 'setMusic',
    command: 'SET MUSIC',
    params: 1,
    paramRules: [
      {
        prepare: onOffArgument,
      },
    ],
  },
  {
    name: 'setVariable',
    command: 'SET VARIABLE',
    params: 2,
    paramRules: [
      null,
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sendImage',
    command: 'SEND IMAGE',
    params: 1,
  },
  {
    name: 'sendText',
    command: 'SEND TEXT',
    params: 1,
    paramRules: [
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'channelStatus',
    command: 'CHANNEL STATUS',
    params: 1,
  },
  {
    name: 'answer',
    command: 'ANSWER',
    params: 0,
  },
  {
    name: 'verbose',
    command: 'VERBOSE',
    params: 2,
    paramRules: [
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'tddMode',
    command: 'TDD MODE',
    params: 1,
    paramRules: [
      {
        prepare: onOffArgument,
      },
    ],
  },
  {
    name: 'noop',
    command: 'NOOP',
    params: 0,
  },
  {
    name: 'gosub',
    command: 'GOSUB',
    params: 4,
  },
  {
    name: 'recordFile',
    command: 'RECORD FILE',
    params: 7,
    buildArgs: recordFileArguments,
  },
  {
    name: 'sayNumber',
    command: 'SAY NUMBER',
    params: 2,
    paramRules: [
      null,
      {
        default: '#',
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sayAlpha',
    command: 'SAY ALPHA',
    params: 2,
    paramRules: [
      null,
      {
        default: '#',
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sayDate',
    command: 'SAY DATE',
    params: 2,
    paramRules: [
      null,
      {
        default: '#',
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sayTime',
    command: 'SAY TIME',
    params: 2,
    paramRules: [
      null,
      {
        default: '#',
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sayDateTime',
    command: 'SAY DATETIME',
    params: 4,
    buildArgs: sayDateTimeArguments,
  },
  {
    name: 'sayDigits',
    command: 'SAY DIGITS',
    params: 2,
    paramRules: [
      null,
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'sayPhonetic',
    command: 'SAY PHONETIC',
    params: 2,
    paramRules: [
      null,
      {
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'controlStreamFile',
    command: 'CONTROL STREAM FILE',
    params: 7,
    buildArgs: controlStreamFileArguments,
  },
  {
    name: 'streamFile',
    command: 'STREAM FILE',
    params: 2,
    paramRules: [
      {
        prepare: quoteArgument,
      },
      {
        default: '#',
        prepare: quoteArgument,
      },
    ],
  },
  {
    name: 'waitForDigit',
    command: 'WAIT FOR DIGIT',
    params: 1,
  },
  {
    name: 'hangup',
    command: 'HANGUP',
    params: 0,
  },
  {
    name: 'asyncAGIBreak',
    command: 'ASYNCAGI BREAK',
    params: 0,
  },
];

const prepareArguments = (
  args: any[],
  rules?: Array<AGIParameterRule | null>,
  count?: number
): string[] => {
  if (!rules || !count) {
    // Optional arguments that were not given are left out instead of being
    // sent as the text "undefined". Asterisk tells arguments apart by their
    // position, so one that is skipped in front of a given one is sent as an
    // empty argument: left out, the next one would take its place (the
    // maximum number of digits of GET DATA would be read as its timeout).
    // The same goes for an empty string: sent as it is, it is no argument.
    const given = (arg: any) => arg !== undefined && arg !== null;
    let count = args.length;
    while (count > 0 && !given(args[count - 1])) count--;
    return args.slice(0, count).map((arg, index) =>
      given(arg) && (String(arg) !== '' || index === count - 1) ? String(arg) : '""');
  }

  return new Array(count).fill(null).map((_, i) => {
    const arg = args[i] !== undefined && args[i] !== null
      ? args[i]
      : (rules[i]?.default || '');

    const prepare = rules[i]?.prepare || ((x: string) => x);
    return prepare(String(arg));
  });
};

/**
 * Builds the line that a command method sends to Asterisk from the
 * arguments the method was called with. AGIContext and MockAGIContext both
 * go through this function, so the mock sends exactly what the real context
 * would.
 */
export const buildCommandLine = (command: AGICommand, args: any[]): string => {
  if (command.buildArgs) {
    return [command.command, ...command.buildArgs(args)].join(' ');
  }
  if (command.params > 0) {
    return command.command + ' ' + prepareArguments(args, command.paramRules, command.params).join(' ');
  }
  return command.command;
};

/**
 * The line sent for dial(), which is EXEC Dial with the three values joined
 * into the application's argument string.
 */
export const dialArguments = (target: string, timeout: number, params: string): string =>
  target + ',' + timeout + ',' + params;
