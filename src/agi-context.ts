import { EventEmitter } from 'events';
import { Socket } from 'net';
import { Readable } from 'stream';
import {
  AGIContext as IAGIContext,
  AGIVariables,
  AGIResponse,
  AGIState,
  ContextOptions,
  AGIResponseCode,
  AGIParameterRule
} from './types.js';
import { agiCommands } from './commands.js';
import { AGIError, AGITimeoutError, AGICommandError, AGIConnectionError, AGIValidationError } from './agi-errors.js';
import { AGILogger, LogLevel } from './logger.js';
import { DevModeManager, AGIMockResponses } from './dev-utils.js';

export class AGIContext extends EventEmitter implements IAGIContext {
  public variables: AGIVariables = {};
  public debug: boolean;
  // When the context was created and when data was last sent to or received
  // from Asterisk (milliseconds since the epoch)
  public readonly createdAt: number = Date.now();
  public lastActivity: number = this.createdAt;

  private logger: AGILogger;
  private conn: Socket;
  private stream: Readable;
  private state: AGIState = AGIState.INIT;
  private msg: string = '';
  private pending: ((err: Error | null, result?: AGIResponse) => void) | null = null;
  private commandTimeout: number;
  private maxRetries: number;
  private retryDelay: number;
  private isConnected: boolean = true;
  private connectionId: string;
  private reconnectionAttempts: number = 0;
  private maxReconnectionAttempts: number = 3;
  private reconnectionDelay: number = 1000;
  private isReconnecting: boolean = false;
  // Set by close(): the connection was ended on purpose
  private closedLocally: boolean = false;
  private closeEmitted: boolean = false;
  // Lines of a multi-line response ("520-..." up to "520 End of proposed usage.")
  private multilineResponse: { code: number; lines: string[] } | null = null;
  // Responses still owed by Asterisk for commands that already timed out
  private orphanedResponses: number = 0;
  // Commands waiting for the running command to finish
  private queue: Array<{
    command: string;
    resolve: (response: AGIResponse) => void;
    reject: (error: Error) => void;
  }> = [];
  private busy: boolean = false;

  // Upper bound for data buffered while waiting for the end of a line or of
  // the variable block; a peer that exceeds it is disconnected.
  private static readonly MAX_BUFFER_LENGTH = 1024 * 1024;

  constructor(conn: Socket, options: ContextOptions = {}) {
    super();

    this.debug = options.debug ?? DevModeManager.isDevMode;
    this.conn = conn;
    this.commandTimeout = options.commandTimeout ?? DevModeManager.getRecommendedTimeout();
    this.maxRetries = options.maxRetries ?? (DevModeManager.isDevMode ? 1 : 3); // Fewer retries in dev
    this.retryDelay = options.retryDelay ?? (DevModeManager.isDevMode ? 500 : 1000);
    this.maxReconnectionAttempts = (options as any).maxReconnectionAttempts ?? 3;
    this.reconnectionDelay = (options as any).reconnectionDelay ?? 1000;
    this.connectionId = `conn_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

    // Initialize enhanced logger
    const logLevel = this.debug ? LogLevel.DEBUG : LogLevel.INFO;
    this.logger = new AGILogger(logLevel, this.connectionId);

    this.stream = new Readable();
    this.stream.setEncoding('utf8');
    this.stream.wrap(this.conn);

    this.stream.on('readable', () => {
      this.msg = this.read();
    });

    this.stream.on('error', (err: Error) => {
      const streamError = new AGIConnectionError(
        `Stream error: ${err.message}`
      );
      streamError.details = {
        originalError: err.message,
        connectionId: this.connectionId,
        isConnected: this.isConnected,
        state: this.state
      };

      this.logger.connectionEvent('error', streamError.details);
      this.isConnected = false;

      // Cancel any pending command
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        pending(streamError);
      }
      this.rejectQueuedCommands(streamError);

      this.emitError(streamError);
    });

    this.stream.on('close', () => {
      this.isConnected = false;
      this.logger.connectionEvent('close', { connectionId: this.connectionId });

      // Cancel any pending command
      const closeError = new AGIConnectionError('Connection closed unexpectedly');
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        pending(closeError);
      }
      this.rejectQueuedCommands(closeError);

      this.emitClose();

      // Attempt reconnection if not manually closed and not in dev mode
      if (!this.closedLocally && !DevModeManager.isDevMode &&
        this.reconnectionAttempts < this.maxReconnectionAttempts && !this.isReconnecting) {
        this.attemptReconnection();
      }
    });

    this.initializeCommands();
  }

  // True while Asterisk owes a response: a command is running or waiting
  // its turn, or one that timed out here is still being executed there.
  public get isBusy(): boolean {
    return this.busy || this.orphanedResponses > 0;
  }

  private read(): string {
    try {
      const buffer = this.stream.read();
      if (!buffer) return this.msg;

      this.lastActivity = Date.now();
      this.msg += buffer;

      if (this.state === AGIState.INIT) {
        // The variable block ends with an empty line
        const end = /\r?\n\r?\n/.exec(this.msg);
        if (!end) {
          this.checkBufferLength();
          return this.msg;
        }

        const variables = this.msg.slice(0, end.index);
        this.msg = this.msg.slice(end.index + end[0].length);
        this.readVariables(variables);
      }

      if (this.state === AGIState.WAITING) {
        // Only complete lines are processed; the rest of the data stays in
        // the buffer until its newline arrives in a later chunk.
        let newline: number;
        while ((newline = this.msg.indexOf('\n')) >= 0) {
          const line = this.msg.slice(0, newline).replace(/\r$/, '');
          this.msg = this.msg.slice(newline + 1);
          this.readResponseLine(line);
        }
        this.checkBufferLength();
      }

      return this.msg;
    } catch (error) {
      const readError = new AGIError(
        'Failed to read from stream',
        undefined,
        undefined,
        {
          originalError: error instanceof Error ? error.message : String(error),
          state: this.state,
          messageLength: this.msg?.length || 0,
          connectionId: this.connectionId
        }
      );
      this.logger.error('Stream read error', readError.details);
      this.emitError(readError);
      return this.msg;
    }
  }

  // Disconnects a peer that keeps sending data without ever ending the line
  private checkBufferLength(): void {
    if (this.msg.length <= AGIContext.MAX_BUFFER_LENGTH) return;

    const overflowError = new AGIError(
      `AGI message too long: more than ${AGIContext.MAX_BUFFER_LENGTH} characters without a line end`,
      undefined,
      undefined,
      { state: this.state, messageLength: this.msg.length, connectionId: this.connectionId }
    );
    this.logger.error('Message too long, closing connection', overflowError.details);

    this.msg = '';
    this.isConnected = false;

    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending(overflowError);
    }
    this.rejectQueuedCommands(overflowError);
    this.emitError(overflowError);

    if (!this.conn.destroyed) {
      this.conn.destroy();
    }
  }

  // Emits 'close' once, whether the peer or close() ended the connection
  private emitClose(): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit('close');
  }

  // Emits 'error' when someone listens for it. An EventEmitter throws on an
  // unhandled 'error' event, and here that would happen inside a socket
  // callback and take the whole process down because of one bad connection.
  private emitError(error: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    } else {
      this.logger.debug('No listener for AGI context error', { error });
    }
  }

  private rejectQueuedCommands(error: Error): void {
    const queued = this.queue;
    this.queue = [];
    queued.forEach((entry) => entry.reject(error));
  }

  private readVariables(msg: string): void {
    try {
      const lines = msg.split('\n');

      if (lines.length === 0) {
        throw new AGIError('No variables received in initialization', undefined, undefined, {
          messageContent: msg,
          connectionId: this.connectionId
        });
      }

      lines.forEach((line: string) => {
        if (!line.trim()) return;

        const colonIndex = line.indexOf(':');
        if (colonIndex === -1) {
          this.logger.debug('Skipping malformed variable line', { line, connectionId: this.connectionId });
          return;
        }

        const name = line.substring(0, colonIndex).trim();
        const value = line.substring(colonIndex + 1).trim();

        if (name) {
          this.variables[name] = value;
        }
      });

      const variableCount = Object.keys(this.variables).length;
      if (variableCount === 0) {
        this.logger.warn('No valid AGI variables found during initialization', {
          rawMessage: msg,
          connectionId: this.connectionId
        });
      }

      this.logger.connectionEvent('variables', {
        count: variableCount,
        channel: this.variables.agi_channel,
        uniqueid: this.variables.agi_uniqueid
      });

      this.emit('variables', this.variables);
      this.setState(AGIState.WAITING);
    } catch (error) {
      const variableError = error instanceof AGIError ? error : new AGIError(
        'Failed to parse AGI variables',
        undefined,
        undefined,
        {
          originalError: error instanceof Error ? error.message : String(error),
          messageContent: msg,
          connectionId: this.connectionId
        }
      );

      this.logger.error('Variable parsing error', variableError.details);
      this.emitError(variableError);
    }
  }

  private readResponseLine(line: string): void {
    if (!line || !line.trim()) return;

    try {
      // Inside a multi-line response: collect lines until "<code> End of ..."
      if (this.multilineResponse) {
        const block = this.multilineResponse;
        if (line.startsWith(`${block.code} `) || line.trim() === String(block.code)) {
          this.multilineResponse = null;
          this.deliverResponse({
            code: block.code,
            result: block.lines[0],
            usage: block.lines.slice(1).join('\n')
          });
        } else {
          block.lines.push(line.trim());
        }
        return;
      }

      // "520-Invalid command syntax.  Proper usage follows:" starts a
      // multi-line response that ends with "520 End of proposed usage."
      const multiline = /^(\d{3})-(.*)$/.exec(line);
      if (multiline) {
        this.multilineResponse = { code: parseInt(multiline[1]), lines: [multiline[2].trim()] };
        return;
      }

      // Handle both "200 result=0" and "511 Command Not Permitted..." formats
      const parsed = /^(\d{3})(?:\s+(.*))?$/.exec(line);

      if (!parsed) {
        if (line.toLowerCase().includes('hangup') || line.toLowerCase().includes('sighup')) {
          this.logger.connectionEvent('hangup', { line, connectionId: this.connectionId });
          this.emit('hangup');
          return;
        }

        // Check for other known patterns that aren't errors
        if (line.startsWith('ASYNCAGI BREAK') || line.includes('Channel was hung up')) {
          this.logger.connectionEvent('channel_event', { line, type: 'hangup', connectionId: this.connectionId });
          this.emit('hangup');
          return;
        }

        // Handle special AGI response patterns that don't match standard format
        if (line.includes('TIMEOUT') || line.includes('Connection timed out')) {
          this.logger.connectionEvent('timeout', { line, connectionId: this.connectionId });
          const timeoutError = new AGITimeoutError('AGI command timeout', 5000);
          if (this.pending) {
            const pending = this.pending;
            this.pending = null;
            pending(timeoutError);
          }
          return;
        }

        // Unknown response format
        const parseError = new AGIError(
          'Failed to parse AGI response',
          undefined,
          this.pending ? 'unknown' : undefined,
          {
            responseLine: line,
            connectionId: this.connectionId,
            hasPendingCommand: !!this.pending
          }
        );

        this.logger.warn('Unparseable response line', parseError.details);

        if (this.pending) {
          const pending = this.pending;
          this.pending = null;
          pending(parseError);
        }

        this.emitError(parseError);
        return;
      }

      const code = parseInt(parsed[1]);
      if (isNaN(code) || code < 100 || code > 999) {
        const invalidCodeError = new AGIError(
          `Invalid AGI response code: ${parsed[1]}`,
          code,
          this.pending ? 'unknown' : undefined,
          {
            responseLine: line,
            parsedCode: parsed[1],
            connectionId: this.connectionId
          }
        );

        this.logger.error('Invalid response code', invalidCodeError.details);

        if (this.pending) {
          const pending = this.pending;
          this.pending = null;
          pending(invalidCodeError);
        }

        this.emitError(invalidCodeError);
        return;
      }

      // Parse the content after the code
      const content = (parsed[2] || '').trim();
      const response: AGIResponse = { code, result: '' };

      if (content.startsWith('result=')) {
        // "result=<result>[ (<value>)][ endpos=<offset>]"
        const rest = content.slice('result='.length);
        const resultEnd = rest.search(/[\s(]/);
        response.result = resultEnd < 0 ? rest : rest.slice(0, resultEnd);

        let tail = resultEnd < 0 ? '' : rest.slice(resultEnd).trim();
        if (tail.startsWith('(')) {
          // What Asterisk (res/res_agi.c) puts in parentheses is either free
          // text that ends the line (GET VARIABLE, GET FULL VARIABLE,
          // DATABASE GET, RECEIVE TEXT), which may itself contain
          // parentheses, or a keyword such as "timeout" or "speech" that may
          // be followed by more fields:
          //   (timeout) endpos=8000
          //   (digit) digit=5 endpos=8000
          //   (speech) endpos=8000 results=1 score0=900 text0="..." grammar0=...
          const beforeEndpos = /^\((.*)\)\s+endpos=\d+$/.exec(tail);
          const speech = /^\(([^()]*)\)\s+endpos=\d+\s+results=\d+(?:\s|$)/.exec(tail);
          let valueEnd: number;
          if (beforeEndpos) {
            // The line ends with the position: the value is everything up
            // to the parenthesis in front of it.
            valueEnd = beforeEndpos[1].length + 1;
          } else if (speech) {
            // The recognised text and the grammar name that follow can
            // contain parentheses of their own.
            valueEnd = speech[1].length + 1;
          } else if (tail.endsWith(')')) {
            // Free text: everything up to the parenthesis that ends the line
            valueEnd = tail.length - 1;
          } else {
            valueEnd = tail.indexOf(')');
          }

          if (valueEnd > 0) {
            response.value = tail.slice(1, valueEnd);
            tail = tail.slice(valueEnd + 1).trim();
          }
        }

        const endpos = /(?:^|\s)endpos=(\d+)/.exec(tail);
        if (endpos) {
          response.endpos = parseInt(endpos[1]);
        }
      } else if (content.includes('(') && content.includes(')')) {
        // Handle cases like "1(timeout)" when not prefixed with result=
        const directMatch = /^([^(]*)(?:\((.*)\))?/.exec(content);
        if (directMatch) {
          response.result = directMatch[1].trim();
          if (directMatch[2]) {
            response.value = directMatch[2];
          }
        } else {
          response.result = content;
        }
      } else {
        // It's a direct message format like "Command Not Permitted on a dead channel"
        response.result = content;
      }

      this.deliverResponse(response);

    } catch (error) {
      const processingError = new AGIError(
        'Error processing AGI response line',
        undefined,
        this.pending ? 'unknown' : undefined,
        {
          originalError: error instanceof Error ? error.message : String(error),
          responseLine: line,
          connectionId: this.connectionId
        }
      );

      this.logger.error('Response processing error', processingError.details);

      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        pending(processingError);
      }

      this.emitError(processingError);
    }
  }

  // Hands a complete response to the command that is waiting for it
  private deliverResponse(response: AGIResponse): void {
    // Asterisk answers every command, in order. A command that timed out on
    // our side still gets its response later; it must not be mistaken for the
    // response to the command that was sent after it.
    if (this.orphanedResponses > 0) {
      this.orphanedResponses--;
      this.logger.debug('Discarding late response to a timed out command', {
        response,
        connectionId: this.connectionId
      });
      return;
    }

    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending(null, response);
    }

    this.emit('response', response);
  }

  private setState(state: AGIState): void {
    this.state = state;
  }

  private send(msg: string, cb?: (err: Error | null, result?: AGIResponse) => void): void {
    try {
      if (!this.isConnected) {
        const connectionError = new AGIConnectionError('Cannot send command: connection is closed');
        if (cb) {
          cb(connectionError);
        } else {
          this.emitError(connectionError);
        }
        return;
      }

      if (cb) {
        this.pending = cb;
      }

      this.lastActivity = Date.now();
      this.conn.write(msg, (error) => {
        if (error) {
          const writeError = new AGIConnectionError(`Failed to write to connection: ${error.message}`);
          this.logger.error('Write error', {
            error: error.message,
            message: msg,
            connectionId: this.connectionId
          });

          if (this.pending && cb) {
            this.pending = null;
            cb(writeError);
          } else {
            this.emitError(writeError);
          }
        }
      });
    } catch (error) {
      const sendError = new AGIConnectionError(
        `Unexpected error sending command: ${error instanceof Error ? error.message : String(error)}`
      );

      this.logger.error('Send error', {
        error: sendError.message,
        message: msg,
        connectionId: this.connectionId
      });

      if (cb) {
        cb(sendError);
      } else {
        this.emitError(sendError);
      }
    }
  }


  public async close(): Promise<void> {
    try {
      this.isConnected = false;
      this.closedLocally = true;

      // Cancel any pending operations
      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        const closeError = new AGIConnectionError('Connection closed during pending operation');
        pending(closeError);
      }
      this.rejectQueuedCommands(new AGIConnectionError('Connection closed before the command was sent'));

      // Close the connection
      if (!this.conn.destroyed) {
        this.conn.destroy();
      }

      // Listeners (a connection manager, for one) must learn about the
      // close before they are removed; the socket's own close event comes
      // too late for them.
      this.emitClose();

      // Clean up listeners
      this.removeAllListeners();

      this.logger.connectionEvent('close', { connectionId: this.connectionId });
    } catch (error) {
      const closeError = new AGIError(
        'Error during connection close',
        undefined,
        undefined,
        {
          originalError: error instanceof Error ? error.message : String(error),
          connectionId: this.connectionId
        }
      );
      this.logger.error('Close error', closeError.details);
      throw closeError;
    }
  }

  public async sendCommand(command: string, retries = 0): Promise<AGIResponse> {
    // A line break would end the command early and make Asterisk run the
    // rest of the text as a second command. Asterisk handles the line as a
    // C string, so a NUL character would silently cut the command short.
    if (typeof command !== 'string' || /[\r\n\0]/.test(command)) {
      throw new AGIValidationError('command', command, 'a single line without line breaks or NUL characters');
    }

    if (!this.isConnected && !DevModeManager.isMockMode) {
      const error = new AGIConnectionError('Connection is closed');
      if (!DevModeManager.shouldSuppressTimeouts()) {
        this.logger.commandError(command, error, retries + 1);
      }
      throw error;
    }

    // Handle mock mode
    if (DevModeManager.isMockMode) {
      return this.handleMockCommand(command);
    }

    // A retry belongs to the command that currently owns the channel
    if (retries > 0) {
      return this.executeCommand(command, retries);
    }

    // AGI is strictly one command, one response. A command issued while
    // another one is running waits for its turn instead of replacing it.
    if (this.busy) {
      return new Promise<AGIResponse>((resolve, reject) => {
        this.queue.push({ command, resolve, reject });
      });
    }

    this.busy = true;
    try {
      return await this.executeCommand(command, 0);
    } finally {
      this.runNextCommand();
    }
  }

  private runNextCommand(): void {
    const next = this.queue.shift();
    if (!next) {
      this.busy = false;
      return;
    }

    if (!this.isConnected) {
      next.reject(new AGIConnectionError('Connection is closed'));
      this.runNextCommand();
      return;
    }

    this.executeCommand(next.command, 0)
      .then(next.resolve, next.reject)
      .finally(() => this.runNextCommand());
  }

  private executeCommand(command: string, retries: number): Promise<AGIResponse> {
    // Log command being sent (only in debug mode to reduce noise)
    if (this.debug) {
      this.logger.commandSent(command, retries + 1);
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (this.pending) {
          this.pending = null;

          // The command is not sent again: Asterisk is still executing it (a
          // long prompt, a Dial, ...) and would run it a second time. Its
          // response will arrive eventually and must be skipped.
          this.orphanedResponses++;

          // Only log timeouts in debug mode or if explicitly requested
          if (!DevModeManager.shouldSuppressTimeouts()) {
            this.logger.commandTimeout(command, this.commandTimeout, retries + 1);
          }

          const error = new AGITimeoutError(command, this.commandTimeout);

          if (DevModeManager.isDevMode && DevModeManager.shouldSuppressTimeouts()) {
            // In dev mode, mark the error so that it can be told apart
            error.isDevelopmentTimeout = true;
          } else {
            this.logger.error('Command timed out', {
              command,
              totalAttempts: retries + 1,
              error: error.toString()
            });
          }
          reject(error);
        }
      }, this.commandTimeout);

      const sentAt = Date.now();
      this.send(command + '\n', (err: Error | null, result?: AGIResponse) => {
        clearTimeout(timeoutId);

        if (err) {
          this.logger.commandError(command, err, retries + 1);

          // Only a command that could not be written is sent again. Any
          // other error (an unparseable or invalid response line, a timeout
          // message) arrives after Asterisk got the command, and sending it
          // again would run it twice (a second Dial, a second prompt).
          // Once the connection is gone a retry can only fail, and waiting
          // for it would keep the caller from learning about the hangup.
          const notSent = err instanceof AGIConnectionError;
          if (retries < this.maxRetries && notSent && this.isConnected) {
            this.logger.debug(`Retrying command due to error in ${this.retryDelay}ms`, {
              command,
              error: err.message,
              attempt: retries + 2
            });

            setTimeout(() => {
              this.sendCommand(command, retries + 1)
                .then(resolve)
                .catch(reject);
            }, this.retryDelay);
          } else {
            reject(err);
          }
        } else if (result) {
          // Add metadata to response
          result.timestamp = Date.now();
          result.duration = result.timestamp - sentAt;
          result.command = command;

          this.logger.commandReceived(result, retries + 1);

          // Check for AGI error codes
          if (result.code >= 400) {
            // Handle dead channel scenario gracefully (511)
            if (result.code === 511 && result.result.toLowerCase().includes('dead channel')) {
              this.logger.info('Command attempted on dead channel', {
                command,
                code: result.code,
                message: result.result,
                connectionId: this.connectionId
              });

              // For dead channel, return the response instead of throwing error
              result.isDeadChannel = true;
              resolve(result);
              return;
            }

            // Handle other 511 Command Not Permitted cases
            if (result.code === 511) {
              this.logger.warn('Command not permitted', {
                command,
                code: result.code,
                message: result.result,
                connectionId: this.connectionId
              });
            }

            // Handle syntax errors (510)
            if (result.code === 510) {
              this.logger.error('Invalid command syntax', {
                command,
                code: result.code,
                message: result.result,
                connectionId: this.connectionId
              });
            }

            // Handle unknown command errors (520)
            if (result.code === 520) {
              this.logger.warn('Unknown or invalid command', {
                command,
                code: result.code,
                message: result.result,
                connectionId: this.connectionId
              });
            }

            // Handle client errors (4xx) - usually don't retry
            const shouldRetry = result.code < 500 && result.code !== 410;

            const error = new AGICommandError(
              result.result || 'Unknown AGI error',
              result.code,
              command,
              { response: result, attempt: retries + 1 }
            );

            if (retries < this.maxRetries && shouldRetry && result.code !== AGIResponseCode.COMMAND_NOT_PERMITTED) {
              this.logger.debug(`Retrying command due to error code in ${this.retryDelay}ms`, {
                command,
                code: result.code,
                attempt: retries + 2
              });

              setTimeout(() => {
                this.sendCommand(command, retries + 1)
                  .then(resolve)
                  .catch(reject);
              }, this.retryDelay);
            } else {
              this.logger.commandError(command, error, retries + 1);
              reject(error);
            }
          } else {
            // Success!
            resolve(result);
          }
        } else {
          const error = new AGIError('No result received', undefined, command, { attempt: retries + 1 });
          this.logger.commandError(command, error, retries + 1);
          reject(error);
        }
      });
    });
  }

  private async handleMockCommand(command: string): Promise<AGIResponse> {
    const mockResponse = AGIMockResponses.getMockResponse(command);

    if (mockResponse) {
      // Simulate delay
      if (mockResponse.delay) {
        await new Promise(resolve => setTimeout(resolve, mockResponse.delay));
      }

      const response: AGIResponse = {
        code: mockResponse.code,
        result: mockResponse.result,
        value: mockResponse.value,
        timestamp: Date.now(),
        command: command
      };

      // Log mock response if debug is enabled
      if (this.debug) {
        this.logger.debug('🎭 Mock response', { command, response });
      }

      return response;
    }

    // Default mock response
    return {
      code: 200,
      result: '0',
      timestamp: Date.now(),
      command: command
    };
  }

  public async onEvent(event: string, timeout?: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const eventTimeout = timeout || 30000; // 30 second default timeout

      // Whichever happens first removes the other listeners and the timer,
      // so repeated calls do not pile up listeners on the context.
      const cleanup = () => {
        clearTimeout(timeoutId);
        this.off(event, eventHandler);
        this.off('error', errorHandler);
      };

      const timeoutId = setTimeout(() => {
        cleanup();
        reject(new AGITimeoutError(`Event '${event}' timeout`, eventTimeout));
      }, eventTimeout);

      const eventHandler = (data: any) => {
        cleanup();
        resolve(data);
      };

      const errorHandler = (error: Error) => {
        cleanup();
        reject(error);
      };

      this.once(event, eventHandler);
      if (event !== 'error') {
        this.once('error', errorHandler);
      }
    });
  }

  private initializeCommands(): void {
    agiCommands.forEach((command) => {
      (this as any)[command.name] = (...args: any[]) => {
        let commandStr: string;
        if (command.buildArgs) {
          commandStr = [command.command, ...command.buildArgs(args)].join(' ');
        } else if (command.params > 0) {
          const preparedArgs = this.prepareArgs(args, command.paramRules, command.params);
          commandStr = command.command + ' ' + preparedArgs.join(' ');
        } else {
          commandStr = command.command;
        }
        return this.sendCommand(commandStr);
      };
    });
  }

  private prepareArgs(
    args: any[],
    argsRules?: Array<AGIParameterRule | null>,
    count?: number
  ): string[] {
    if (!argsRules || !count) {
      // Optional arguments that were not given are left out instead of being
      // sent as the text "undefined"
      return args.filter(arg => arg !== undefined && arg !== null).map(arg => String(arg));
    }

    return new Array(count).fill(null).map((_, i) => {
      let arg = args[i] !== undefined && args[i] !== null
        ? args[i]
        : (argsRules[i]?.default || '');

      const prepare = argsRules[i]?.prepare || ((x: string) => x);
      return prepare(String(arg));
    });
  }

  // Sugar command with error recovery
  public async dial(target: string, timeout: number, params: string): Promise<AGIResponse> {
    try {
      return await this.exec('Dial', target + ',' + timeout + ',' + params);
    } catch (error) {
      // Add context for dial-specific errors
      if (error instanceof AGIError) {
        error.details = {
          ...error.details,
          dialTarget: target,
          dialTimeout: timeout,
          dialParams: params
        };
      }
      throw error;
    }
  }

  // Error recovery method
  private async attemptReconnection(): Promise<void> {
    if (this.isReconnecting) return;

    this.isReconnecting = true;
    this.reconnectionAttempts++;

    this.logger.info('Attempting reconnection', {
      attempt: this.reconnectionAttempts,
      maxAttempts: this.maxReconnectionAttempts,
      delay: this.reconnectionDelay,
      connectionId: this.connectionId
    });

    try {
      await new Promise(resolve => setTimeout(resolve, this.reconnectionDelay));

      // Emit reconnection attempt event
      this.emit('reconnecting', {
        attempt: this.reconnectionAttempts,
        maxAttempts: this.maxReconnectionAttempts
      });

      // Note: Actual reconnection logic would need to be implemented
      // by the server that creates AGIContext instances
      this.emit('reconnection-needed', {
        connectionId: this.connectionId,
        attempt: this.reconnectionAttempts
      });

    } catch (error) {
      this.logger.error('Reconnection attempt failed', {
        attempt: this.reconnectionAttempts,
        error: error instanceof Error ? error.message : String(error),
        connectionId: this.connectionId
      });

      if (this.reconnectionAttempts >= this.maxReconnectionAttempts) {
        this.logger.error('Max reconnection attempts reached', {
          maxAttempts: this.maxReconnectionAttempts,
          connectionId: this.connectionId
        });

        const finalError = new AGIConnectionError(
          'Connection lost and reconnection failed after maximum attempts'
        );
        finalError.details = {
          reconnectionAttempts: this.reconnectionAttempts,
          maxAttempts: this.maxReconnectionAttempts,
          connectionId: this.connectionId
        };

        this.emit('connection-failed', finalError);
      } else {
        // Try again after a longer delay
        setTimeout(() => {
          this.attemptReconnection();
        }, this.reconnectionDelay * this.reconnectionAttempts);
      }
    } finally {
      this.isReconnecting = false;
    }
  }

  // Method to reset connection state
  public resetConnection(): void {
    this.reconnectionAttempts = 0;
    this.isReconnecting = false;
    this.isConnected = true;

    this.logger.info('Connection state reset', {
      connectionId: this.connectionId
    });
  }

  // Health check method
  public async healthCheck(): Promise<boolean> {
    try {
      if (!this.isConnected) {
        return false;
      }

      // Send a no-op command to verify connection
      await this.noop();
      return true;

    } catch (error) {
      this.logger.warn('Health check failed', {
        error: error instanceof Error ? error.message : String(error),
        connectionId: this.connectionId
      });
      return false;
    }
  }

  // Placeholder implementations for all AGI commands - these will be overridden by initializeCommands()
  public async answer(): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async hangup(): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async noop(): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async getVariable(name: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async getFullVariable(name: string, channel?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setVariable(name: string, value: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async streamFile(filename: string, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async controlStreamFile(filename: string, escapeDigits?: string, skipms?: number, ffchar?: string, rewchr?: string, pausechr?: string, offsetms?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async recordFile(filename: string, format?: string, escapeDigits?: string, timeout?: number, offsetSamples?: number, beep?: boolean, silence?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayNumber(number: number, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayAlpha(text: string, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayDate(date: number, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayTime(time: number, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayDateTime(datetime: number, escapeDigits?: string, format?: string, timezone?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayDigits(digits: string, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sayPhonetic(text: string, escapeDigits?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async getData(filename: string, timeout?: number, maxDigits?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async getOption(filename: string, escapeDigits?: string, timeout?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async waitForDigit(timeout: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async receiveChar(timeout: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async receiveText(timeout: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async channelStatus(channel?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setAutoHangup(time: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setCallerID(callerid: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setContext(context: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setExtension(extension: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setPriority(priority: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async setMusic(on: boolean): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async databaseGet(family: string, key: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async databasePut(family: string, key: string, value: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async databaseDel(family: string, key: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async databaseDelTree(family: string, keyTree?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechCreate(engine: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechDestroy(): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechLoadGrammar(grammar: string, path: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechUnloadGrammar(grammar: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechActivateGrammar(grammar: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechDeactivateGrammar(grammar: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechSet(name: string, value: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async speechRecognize(prompt: string, timeout: number, offset?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async exec(application: string, ...args: string[]): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sendImage(image: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async sendText(text: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async verbose(message: string, level?: number): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async tddMode(on: boolean): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async gosub(context: string, extension: string, priority: number, args?: string): Promise<AGIResponse> { throw new Error('Not implemented'); }
  public async asyncAGIBreak(): Promise<AGIResponse> { throw new Error('Not implemented'); }
}