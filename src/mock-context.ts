import { EventEmitter } from 'events';
import { AGIContext as IAGIContext, AGICommandMethods, AGIVariables, AGIResponse } from './types.js';
import { AGIMockResponses } from './dev-utils.js';
import { AGIValidationError } from './agi-errors.js';
import { agiCommands, buildCommandLine, dialArguments } from './commands.js';

/**
 * Mock AGI Context that simulates AGI functionality without real connections
 * Used for clean development testing without socket connections
 */
// The command methods (answer, streamFile, ...) are added to the prototype
// below the class; this declaration gives them their types. Being ordinary
// methods, a subclass can replace any of them.
export interface MockAGIContext extends AGICommandMethods { }

export class MockAGIContext extends EventEmitter implements IAGIContext {
  public variables: AGIVariables = {
    agi_channel: 'SIP/mock-channel-001',
    agi_uniqueid: 'mock-' + Date.now(),
    agi_callerid: '1234567890',
    agi_context: 'default',
    agi_extension: '1000',
    agi_priority: '1',
    agi_language: 'en',
    agi_type: 'SIP',
    agi_accountcode: '',
    agi_enhanced: '0.0',
    agi_version: '20.3.0'
  };

  public debug: boolean = false;

  constructor() {
    super();

    // Emit variables immediately to simulate AGI initialization
    setTimeout(() => {
      this.emit('variables', this.variables);
    }, 10);
  }

  public async sendCommand(command: string): Promise<AGIResponse> {
    // Same rule as the real context: a command is exactly one line
    if (typeof command !== 'string' || /[\r\n\0]/.test(command)) {
      throw new AGIValidationError('command', command, 'a single line without line breaks or NUL characters');
    }

    // Always use mock responses
    const mockResponse = AGIMockResponses.getMockResponse(command);

    if (mockResponse) {
      // Simulate realistic delay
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
      const eventTimeout = timeout || 30000;

      const timeoutId = setTimeout(() => {
        reject(new Error(`Mock event '${event}' timeout after ${eventTimeout}ms`));
      }, eventTimeout);

      const eventHandler = (data: any) => {
        clearTimeout(timeoutId);
        resolve(data);
      };

      this.once(event, eventHandler);
    });
  }

  public async close(): Promise<void> {
    // Mock close - no actual connection to close
    return Promise.resolve();
  }

  public async dial(target: string, timeout: number, params: string): Promise<AGIResponse> {
    return this.exec('Dial', dialArguments(target, timeout, params));
  }

  // Enhanced methods for error recovery
  public async healthCheck(): Promise<boolean> {
    // Mock always healthy
    return Promise.resolve(true);
  }

  public resetConnection(): void {
    // Mock - nothing to reset
  }
}

// The command methods are created from the same definitions and by the same
// function as those of the real context, so both send identical command lines.
agiCommands.forEach((command) => {
  (MockAGIContext.prototype as any)[command.name] = function (this: MockAGIContext, ...args: any[]) {
    return this.sendCommand(buildCommandLine(command, args));
  };
});
