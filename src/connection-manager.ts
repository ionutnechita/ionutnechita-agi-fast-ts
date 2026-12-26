import { EventEmitter } from 'events';
import { AGIContext } from './types.js';
import { AGIConnectionError } from './agi-errors.js';

export interface ConnectionStats {
  total: number;
  active: number;
  idle: number;
  failed: number;
  averageResponseTime: number;
}

export class AGIConnectionManager extends EventEmitter {
  private connections = new Map<string, AGIContext>();
  // When each connection was added, or last produced a response; used for
  // contexts that do not report their own activity
  private lastSeen = new Map<string, number>();
  private stats: ConnectionStats = {
    total: 0,
    active: 0,
    idle: 0,
    failed: 0,
    averageResponseTime: 0
  };
  private responseTimes: number[] = [];
  private maxConnections: number;
  private connectionTimeout: number;
  private cleanupTimer: ReturnType<typeof setInterval>;

  /**
   * @param maxConnections    most connections tracked at once
   * @param connectionTimeout milliseconds without activity after which an
   *                          idle connection is closed (default: 5 minutes)
   * @param cleanupInterval   milliseconds between checks for idle
   *                          connections (default: 1 minute)
   */
  constructor(maxConnections: number = 100, connectionTimeout: number = 300000, cleanupInterval: number = 60000) {
    super();
    this.maxConnections = maxConnections;
    this.connectionTimeout = connectionTimeout;

    // Cleanup inactive connections periodically. The timer must not keep the
    // process alive on its own once everything else has finished.
    this.cleanupTimer = setInterval(() => this.cleanupConnections(), cleanupInterval);
    this.cleanupTimer.unref?.();
  }

  /**
   * Stops the periodic cleanup. Call it when the manager is no longer needed.
   */
  public destroy(): void {
    clearInterval(this.cleanupTimer);
  }

  public addConnection(id: string, context: AGIContext): void {
    const tracked = this.connections.get(id);
    // Already tracked under this id: nothing to add or to count again
    if (tracked === context) return;
    // An id that is in use is handed over: its former connection is no
    // longer tracked (and no longer counted) from here on.
    if (tracked) this.removeConnection(id);

    if (this.connections.size >= this.maxConnections) {
      throw new AGIConnectionError(`Maximum connections (${this.maxConnections}) reached`);
    }

    this.connections.set(id, context);
    this.lastSeen.set(id, Date.now());
    this.stats.total++;
    this.stats.active++;

    // Track connection events
    context.on('close', () => {
      // Not a context that was removed earlier and whose id has since been
      // given to another connection
      if (this.connections.get(id) === context) {
        this.removeConnection(id);
      }
    });

    context.on('error', (error) => {
      this.stats.failed++;
      this.emit('connectionError', id, error);
    });

    // Track response times
    context.on('response', (response) => {
      if (this.connections.get(id) === context) {
        this.lastSeen.set(id, Date.now());
      }

      // How long Asterisk took to answer the command
      if (typeof response?.duration === 'number') {
        this.responseTimes.push(response.duration);

        // Keep only last 100 response times for average calculation
        if (this.responseTimes.length > 100) {
          this.responseTimes.shift();
        }

        this.stats.averageResponseTime =
          this.responseTimes.reduce((a, b) => a + b, 0) / this.responseTimes.length;
      }
    });

    this.emit('connectionAdded', id, context);
  }

  public removeConnection(id: string): void {
    const context = this.connections.get(id);
    if (context) {
      this.connections.delete(id);
      this.lastSeen.delete(id);
      this.stats.active--;
      this.emit('connectionRemoved', id);
    }
  }

  public getConnection(id: string): AGIContext | undefined {
    return this.connections.get(id);
  }

  public getAllConnections(): Map<string, AGIContext> {
    return new Map(this.connections);
  }

  public getStats(): ConnectionStats {
    // Idle connections are the tracked ones that are not waiting for Asterisk
    const idle = Array.from(this.connections.values()).filter((context) => !context.isBusy).length;
    return { ...this.stats, idle };
  }

  public async closeAllConnections(): Promise<void> {
    const closePromises = Array.from(this.connections.values()).map(
      context => context.close().catch(() => { }) // Ignore close errors
    );

    await Promise.all(closePromises);
    this.connections.clear();
    this.lastSeen.clear();
    this.stats.active = 0;
  }

  private cleanupConnections(): void {
    const now = Date.now();
    const toRemove: string[] = [];

    for (const [id, context] of this.connections) {
      // A connection that is waiting for Asterisk is not idle, however long
      // the command takes (a Dial lasts as long as the call).
      if (context.isBusy) continue;

      // Remove connections that haven't been active for too long
      const lastActivity = Math.max(
        context.lastActivity ?? context.createdAt ?? 0,
        this.lastSeen.get(id) ?? 0
      );
      if (now - lastActivity > this.connectionTimeout) {
        toRemove.push(id);
      }
    }

    for (const id of toRemove) {
      const context = this.connections.get(id);
      if (context) {
        context.close().catch(() => { }); // This will trigger removeConnection
      }
    }

    if (toRemove.length > 0) {
      this.emit('connectionsCleanedUp', toRemove);
    }
  }
}