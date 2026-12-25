import { EventEmitter } from 'events';
import { createServer, Server, Socket } from 'net';
import { AGIServerOptions, AGIHandler } from './types.js';
import { AGIContext } from './agi-context.js';
import { DevModeManager } from './dev-utils.js';

export class AGIServer extends EventEmitter {
  private options: Required<Pick<AGIServerOptions, 'port' | 'debug' | 'logger' | 'host'>>;
  private contextOptions: Pick<AGIServerOptions, 'commandTimeout' | 'maxRetries' | 'retryDelay'>;
  private handler: AGIHandler;
  private server: Server;

  constructor(handler: AGIHandler, options: AGIServerOptions = {}) {
    super();

    this.options = {
      port: options.port ?? 8090,
      debug: options.debug ?? false,
      logger: options.logger ?? false,
      host: options.host ?? 'localhost',
    };

    // Passed on to every AGIContext; left undefined they use its defaults
    this.contextOptions = {};
    if (options.commandTimeout !== undefined) this.contextOptions.commandTimeout = options.commandTimeout;
    if (options.maxRetries !== undefined) this.contextOptions.maxRetries = options.maxRetries;
    if (options.retryDelay !== undefined) this.contextOptions.retryDelay = options.retryDelay;

    this.handler = handler;

    this.server = createServer((connection: Socket) => {
      // In mock mode, don't use real socket connections
      if (DevModeManager.isMockMode) {
        // Close the real connection immediately to prevent timeouts
        connection.destroy();
        return;
      }

      const context = new AGIContext(connection, {
        ...this.contextOptions,
        debug: this.options.debug,
        logger: this.options.logger,
      });

      // A handler that throws, or an async handler that rejects, must not
      // take the server down or leave the call waiting forever.
      try {
        const result: unknown = this.handler(context);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
            this.handleHandlerError(context, error);
          });
        }
      } catch (error) {
        this.handleHandlerError(context, error);
      }
    });
  }

  private handleHandlerError(context: AGIContext, error: unknown): void {
    const handlerError = error instanceof Error ? error : new Error(String(error));

    if (this.listenerCount('handlerError') > 0) {
      this.emit('handlerError', handlerError, context);
    } else {
      console.error('AGI handler failed:', handlerError);
    }

    // Hand the call back to the dialplan
    context.close().catch(() => { });
  }

  public init(): void {
    this.server.on('error', (error) => {
      // In dev mode, suppress connection errors that are expected
      if (!DevModeManager.shouldSuppressTimeouts()) {
        this.emit('error', new Error('Internal TCP server error: ' + error.message));
      }
    });

    this.server.on('close', () => {
      this.emit('close');
    });

    this.server.listen(this.options.port, this.options.host, () => {
      console.log('AGI server listening on', this.options.port);
    });
  }

  public close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((err?: Error) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }
}