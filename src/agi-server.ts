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
  // The calls in progress, so that close() can end them
  private contexts = new Set<AGIContext>();
  // Between init() and the moment the socket listens (or fails to)
  private starting = false;
  // The close() in progress, shared by the calls made until it has finished
  private closing: Promise<void> | null = null;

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

      this.contexts.add(context);
      context.on('close', () => {
        this.contexts.delete(context);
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

    // Registered here and not in init(): a server that is closed and
    // started again would otherwise report every error and every close
    // once for each time it was started.
    this.server.on('error', (error) => {
      this.starting = false;

      // In dev mode, suppress connection errors that are expected
      if (DevModeManager.shouldSuppressTimeouts()) return;

      // An 'error' event that nobody listens for is thrown. While the
      // server is being closed that would be an error about a server that
      // is no longer wanted, and it would keep close() from ever resolving:
      // the listener it waits with comes after this one.
      if (this.closing && this.listenerCount('error') === 0) return;

      this.emit('error', new Error('Internal TCP server error: ' + error.message));
    });

    this.server.on('close', () => {
      this.emit('close');
    });
  }

  private handleHandlerError(context: AGIContext, error: unknown): void {
    const handlerError = error instanceof Error ? error : new Error(String(error));

    if (this.listenerCount('handlerError') > 0) {
      this.emit('handlerError', handlerError, context);
    } else if (typeof this.options.logger === 'function') {
      this.options.logger('AGI handler failed:', handlerError);
    } else {
      console.error('AGI handler failed:', handlerError);
    }

    // Hand the call back to the dialplan
    context.close().catch(() => { });
  }

  public init(): void {
    this.starting = true;

    this.server.listen(this.options.port, this.options.host, () => {
      this.starting = false;

      // The port that was bound: with port 0 the system picks a free one
      const address = this.server.address();
      const port = address && typeof address === 'object' ? address.port : this.options.port;

      // A logger function given in the options replaces the console
      if (typeof this.options.logger === 'function') {
        this.options.logger('AGI server listening on', port);
      } else {
        console.log('AGI server listening on', port);
      }
    });
  }

  /**
   * Shuts the server down: stops accepting connections and closes the calls
   * in progress, which rejects the commands they are waiting on. Resolves
   * once the listening socket and every connection are closed. Closing a
   * server that is not listening is not an error. Calls made while the
   * server is closing all resolve when it is closed.
   */
  public close(): Promise<void> {
    // A second call would find the socket no longer listening and the list
    // of calls already emptied, and resolve before anything was closed.
    if (!this.closing) {
      const closing: Promise<void> = this.shutDown().finally(() => {
        if (this.closing === closing) this.closing = null;
      });
      this.closing = closing;
    }
    return this.closing;
  }

  private shutDown(): Promise<void> {
    // A later close() must not wait for this start as well
    const starting = this.starting;
    this.starting = false;

    const stopped = new Promise<void>((resolve, reject) => {
      // Calls back once the socket no longer listens and all connections
      // have ended
      const closeServer = () => this.server.close((err?: Error) => {
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
        } else {
          resolve();
        }
      });

      if (this.server.listening) {
        closeServer();
      } else if (starting) {
        // init() has been called, but the socket is not bound yet (Node
        // looks the host name up first). Closing now would do nothing and
        // leave a server that starts to listen a moment later.
        const onListening = () => {
          this.server.off('error', onError);
          closeServer();
        };
        const onError = () => {
          this.server.off('listening', onListening);
          resolve();
        };
        this.server.once('listening', onListening);
        this.server.once('error', onError);
      } else {
        resolve();
      }
    });

    const contexts = Array.from(this.contexts);
    this.contexts.clear();
    const ended = Promise.all(contexts.map((context) => context.close().catch(() => { })));

    return Promise.all([stopped, ended]).then(() => undefined);
  }
}
