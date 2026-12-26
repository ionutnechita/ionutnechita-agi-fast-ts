export interface AGIServerOptions {
  port?: number;
  debug?: boolean;
  logger?: LoggerFunction | boolean; // A function receives the messages of the server and of its contexts instead of the console
  host?: string; // Host address to bind server to (default: 'localhost')
  commandTimeout?: number; // Milliseconds to wait for the response to a command
  maxRetries?: number; // Retries of a command that could not be written to the socket; a command Asterisk may have received is never sent again
  retryDelay?: number; // Milliseconds between retries
}

export interface LoggerFunction {
  (arrow: string, data: any): void;
}

export interface AGIResponse {
  code: number;
  result: string;
  value?: string;
  endpos?: number; // Playback position in samples ("endpos=") reported by STREAM FILE, RECORD FILE, ...
  usage?: string; // Usage text of a multi-line 520 "Invalid command syntax" response
  timestamp?: number; // When the response arrived (milliseconds since the epoch)
  duration?: number; // Milliseconds between sending the command and receiving this response
  command?: string;
  isDeadChannel?: boolean; // Indicates if the response was from a dead channel (code 511)
}

// The response codes Asterisk sends (res/res_agi.c, unchanged since 1.4)
export enum AGIResponseCode {
  // "200 result=..."
  SUCCESS = 200,

  // The deprecated names come first: looking a code up by its number
  // (AGIResponseCode[510]) gives the last name declared for it.

  /** @deprecated Use INVALID_OR_UNKNOWN_COMMAND */
  INVALID_COMMAND = 510,
  /** @deprecated Use INVALID_OR_UNKNOWN_COMMAND */
  UNKNOWN_COMMAND = 510,
  // "510 Invalid or unknown command"
  INVALID_OR_UNKNOWN_COMMAND = 510,

  // "511 Command Not Permitted on a dead channel or intercept routine"
  COMMAND_NOT_PERMITTED = 511,
  COMMAND_NOT_PERMITTED_ON_DEAD_CHANNEL = 511,

  /** @deprecated Use INVALID_COMMAND_SYNTAX */
  USAGE_ERROR = 520,
  // "520 Invalid command syntax." followed by the usage of the command
  INVALID_COMMAND_SYNTAX = 520,
}

export interface AGICommandResult {
  success: boolean;
  response: AGIResponse;
  error?: Error;
}

export interface AGIVariables {
  [key: string]: string;
}

export enum AGIState {
  INIT = 0,
  WAITING = 2,
}

export interface AGIParameterRule {
  default?: string;
  prepare?: (value: string) => string;
}

export interface AGICommand {
  name: string;
  command: string;
  params: number;
  paramRules?: Array<AGIParameterRule | null>;
  // Builds the argument list itself, for commands whose optional arguments
  // are keywords rather than positional values (RECORD FILE)
  buildArgs?: (args: any[]) => string[];
}

export interface ContextOptions {
  debug?: boolean;
  logger?: LoggerFunction | boolean; // A function receives the context's messages instead of the console
  commandTimeout?: number; // milliseconds
  maxRetries?: number;
  retryDelay?: number; // milliseconds
  /** @deprecated Has no effect: a FastAGI connection is opened by Asterisk and cannot be re-established from here */
  maxReconnectionAttempts?: number;
  /** @deprecated Has no effect, see maxReconnectionAttempts */
  reconnectionDelay?: number; // milliseconds
}

// Declared as a method so that parameters are checked bivariantly: a handler
// may type its argument as this interface or as the AGIContext class that
// the server actually passes in.
export type AGIHandler = {
  handler(context: AGIContext): void | Promise<void>;
}['handler'];

export interface AGIContext extends AGICommandMethods {
  // Properties
  variables: AGIVariables;
  debug: boolean;

  // Activity tracking (optional: AGIConnectionManager uses it when present)
  readonly createdAt?: number; // When the context was created
  lastActivity?: number; // When data was last sent or received
  readonly isBusy?: boolean; // True while a command is waiting for its response

  // EventEmitter methods
  on(event: string, listener: (...args: any[]) => void): this;
  emit(event: string, ...args: any[]): boolean;

  // Core methods
  onEvent(event: string, timeout?: number): Promise<any>;
  close(): Promise<void>;
  sendCommand(command: string): Promise<AGIResponse>;
  dial(target: string, timeout: number, params: string): Promise<AGIResponse>;

  // Enhanced methods
  healthCheck(): Promise<boolean>;
  resetConnection(): void;
}

// One method for each AGI command
export interface AGICommandMethods {
  // AGI Commands - Basic
  answer(): Promise<AGIResponse>;
  hangup(): Promise<AGIResponse>;
  noop(): Promise<AGIResponse>;

  // AGI Commands - Variables
  getVariable(name: string): Promise<AGIResponse>;
  getFullVariable(name: string, channel?: string): Promise<AGIResponse>;
  setVariable(name: string, value: string): Promise<AGIResponse>;

  // AGI Commands - Audio/Speech
  streamFile(filename: string, escapeDigits?: string): Promise<AGIResponse>;
  controlStreamFile(filename: string, escapeDigits?: string, skipms?: number,
    ffchar?: string, rewchr?: string, pausechr?: string, offsetms?: number): Promise<AGIResponse>;
  recordFile(filename: string, format?: string, escapeDigits?: string, timeout?: number,
    offsetSamples?: number, beep?: boolean, silence?: number): Promise<AGIResponse>;

  // AGI Commands - Say
  sayNumber(number: number, escapeDigits?: string): Promise<AGIResponse>;
  sayAlpha(text: string, escapeDigits?: string): Promise<AGIResponse>;
  sayDate(date: number, escapeDigits?: string): Promise<AGIResponse>;
  sayTime(time: number, escapeDigits?: string): Promise<AGIResponse>;
  sayDateTime(datetime: number, escapeDigits?: string, format?: string, timezone?: string): Promise<AGIResponse>;
  sayDigits(digits: string, escapeDigits?: string): Promise<AGIResponse>;
  sayPhonetic(text: string, escapeDigits?: string): Promise<AGIResponse>;

  // AGI Commands - Input
  getData(filename: string, timeout?: number, maxDigits?: number): Promise<AGIResponse>;
  getOption(filename: string, escapeDigits?: string, timeout?: number): Promise<AGIResponse>;
  waitForDigit(timeout: number): Promise<AGIResponse>;
  receiveChar(timeout: number): Promise<AGIResponse>;
  receiveText(timeout: number): Promise<AGIResponse>;

  // AGI Commands - Channel Control
  channelStatus(channel?: string): Promise<AGIResponse>;
  setAutoHangup(time: number): Promise<AGIResponse>;
  setCallerID(callerid: string): Promise<AGIResponse>;
  setContext(context: string): Promise<AGIResponse>;
  setExtension(extension: string): Promise<AGIResponse>;
  setPriority(priority: number): Promise<AGIResponse>;
  setMusic(on: boolean): Promise<AGIResponse>;

  // AGI Commands - Database
  databaseGet(family: string, key: string): Promise<AGIResponse>;
  databasePut(family: string, key: string, value: string): Promise<AGIResponse>;
  databaseDel(family: string, key: string): Promise<AGIResponse>;
  databaseDelTree(family: string, keyTree?: string): Promise<AGIResponse>;

  // AGI Commands - Speech Recognition
  speechCreate(engine: string): Promise<AGIResponse>;
  speechDestroy(): Promise<AGIResponse>;
  speechLoadGrammar(grammar: string, path: string): Promise<AGIResponse>;
  speechUnloadGrammar(grammar: string): Promise<AGIResponse>;
  speechActivateGrammar(grammar: string): Promise<AGIResponse>;
  speechDeactivateGrammar(grammar: string): Promise<AGIResponse>;
  speechSet(name: string, value: string): Promise<AGIResponse>;
  speechRecognize(prompt: string, timeout: number, offset?: number): Promise<AGIResponse>;

  // AGI Commands - Misc
  exec(application: string, ...args: string[]): Promise<AGIResponse>;
  sendImage(image: string): Promise<AGIResponse>;
  sendText(text: string): Promise<AGIResponse>;
  verbose(message: string, level?: number): Promise<AGIResponse>;
  tddMode(on: boolean): Promise<AGIResponse>;
  gosub(context: string, extension: string, priority: number, args?: string): Promise<AGIResponse>;
  asyncAGIBreak(): Promise<AGIResponse>;
}