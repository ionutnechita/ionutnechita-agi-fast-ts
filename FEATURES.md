# AGI Fast TypeScript - Features Overview

## 🎯 Core Features

### Complete AGI Command Support
- **47 AGI Commands**: The standard Asterisk AGI commands, plus `dial()` as a shortcut for `EXEC Dial`
- **Parameter Preparation**: Defaults and quoting for command arguments; `EnhancedAGICommands` adds argument validation for some commands
- **Type Safety**: Full TypeScript support with comprehensive type definitions

### Enhanced Error Handling
- **Dead Channel Detection**: Graceful handling of hung-up calls during operations
- **Specific Error Types**: `AGIError`, `AGITimeoutError`, `AGICommandError`, `AGIConnectionError`
- **Lost Connections**: Running and queued commands are rejected as soon as the connection is lost, and the context emits `close`. A FastAGI connection is opened by Asterisk and cannot be re-established by the library, so there is no reconnection: the `reconnecting` and `reconnection-needed` events of earlier versions are no longer emitted, and the `maxReconnectionAttempts` and `reconnectionDelay` options are deprecated and ignored
- **Error Context**: Detailed error information with connection IDs and command context

### Connection Management
- **Health Check**: `context.healthCheck()` sends `NOOP` and reports whether Asterisk answered
- **Retries**: Configurable retry count and delay for commands that could not be written to the socket
- **Connection Registry**: `AGIConnectionManager` is an optional registry of contexts with a connection limit, counters, the average time Asterisk takes to answer, and cleanup of contexts that have been idle for too long. It is not a connection pool: every connection belongs to one call
- **Timeout Management**: Configurable command timeouts; a command that reached Asterisk is never sent a second time
- **Shutdown**: `AGIServer.close()` stops accepting connections, closes the calls in progress and resolves when they are gone

### Logging
- **Console Logging**: Each context writes timestamped lines to the console through `AGILogger`, with the details of an event attached as JSON
- **Log Levels**: `AGILogger` has error, warn, info, debug and trace levels; a context logs at debug level when `debug` is on and at info level otherwise
- **Timing**: Every response carries `duration`, the milliseconds Asterisk took to answer the command
- **Logger Function**: The `logger` option of `AGIServer` (and of `AGIContext`) takes a function that receives the messages of the server and of its contexts instead of the console

## 🔧 Configuration Options

### Server Configuration
```typescript
const agi = new AGIServer(handler, {
  port: 8090,                    // Bind port (default: 8090)
  host: '0.0.0.0',              // Bind address (default: 'localhost')
  debug: true,                   // Enable debug logging (default: false)
  logger: (message, data) => console.log(message, data) // Receives the messages of the server and its contexts (default: console)
});
```

### Context Configuration
```typescript
const context = new AGIContext(socket, {
  debug: false,                  // Debug mode
  commandTimeout: 5000,          // Command timeout in ms (default: 30000, or 2000 in development mode)
  maxRetries: 3,                 // Max retries of a command that could not be written to the socket (default: 3); a command Asterisk may have received is never sent again
  retryDelay: 1000              // Delay between retries (default: 1000ms)
});
```

## 📋 Supported AGI Commands

### Basic Commands
- `answer()` - Answer the channel
- `hangup()` - Hang up the channel
- `noop()` - No operation (useful for testing)

### Variable Management
- `getVariable(name)` - Get channel variable
- `setVariable(name, value)` - Set channel variable
- `getFullVariable(name, channel?)` - Get full variable with channel context

### Audio & Media
- `streamFile(filename, escapeDigits?)` - Stream audio file
- `controlStreamFile(filename, escapeDigits?, skipms?, ffchar?, rewchr?, pausechr?, offsetms?)` - Advanced audio streaming
- `recordFile(filename, format?, escapeDigits?, timeout?, offsetSamples?, beep?, silence?)` - Record audio (`timeout` in milliseconds, -1 for no limit; `silence` in seconds)

### Speech Synthesis
- `sayNumber(number, escapeDigits?)` - Say number
- `sayAlpha(text, escapeDigits?)` - Say text alphabetically
- `sayDate(date, escapeDigits?)` - Say date
- `sayTime(time, escapeDigits?)` - Say time
- `sayDateTime(datetime, escapeDigits?, format?, timezone?)` - Say date and time
- `sayDigits(digits, escapeDigits?)` - Say digits
- `sayPhonetic(text, escapeDigits?)` - Say text phonetically

### Input Collection
- `getData(filename, timeout?, maxDigits?)` - Play prompt and collect DTMF
- `getOption(filename, escapeDigits?, timeout?)` - Play prompt and wait for single digit
- `waitForDigit(timeout)` - Wait for single DTMF digit
- `receiveChar(timeout)` - Receive single character
- `receiveText(timeout)` - Receive text message

### Channel Control
- `channelStatus(channel?)` - Get channel status
- `setAutoHangup(time)` - Set automatic hangup time
- `setCallerID(callerid)` - Set caller ID
- `setContext(context)` - Set dialplan context
- `setExtension(extension)` - Set extension
- `setPriority(priority)` - Set priority
- `setMusic(on)` - Enable/disable music on hold

### Database Operations
- `databaseGet(family, key)` - Get database value
- `databasePut(family, key, value)` - Store database value
- `databaseDel(family, key)` - Delete database entry
- `databaseDelTree(family, keyTree?)` - Delete database tree

### Speech Recognition
- `speechCreate(engine)` - Create speech recognition instance
- `speechDestroy()` - Destroy speech recognition instance
- `speechLoadGrammar(grammar, path)` - Load speech grammar
- `speechUnloadGrammar(grammar)` - Unload speech grammar
- `speechActivateGrammar(grammar)` - Activate speech grammar
- `speechDeactivateGrammar(grammar)` - Deactivate speech grammar
- `speechSet(name, value)` - Set speech recognition parameter
- `speechRecognize(prompt, timeout, offset?)` - Perform speech recognition

### Utility Commands
- `exec(application, ...args)` - Execute dialplan application
- `dial(target, timeout, params)` - Dial number (sugar command)
- `sendImage(image)` - Send image to channel
- `sendText(text)` - Send text message
- `verbose(message, level?)` - Send verbose message to Asterisk
- `tddMode(on)` - Enable/disable TDD mode
- `gosub(context, extension, priority, args?)` - Gosub to dialplan location
- `asyncAGIBreak()` - Break out of async AGI

## 🧪 Testing & Quality Assurance

### Test Coverage
- **200+ Tests**: Command formatting, protocol parsing and real-socket sessions (`bun test`)
- **Protocol Tests**: Sessions over real loopback TCP connections, with the test playing the part of Asterisk; every response form found in Asterisk's `res_agi.c` is covered. The suite does not run against a live Asterisk
- **Error Scenarios**: Timeouts, hangups, lost connections, unparseable responses and failing handlers
- **Mock Parity**: Every command method is checked to send the same line from `MockAGIContext` and `AGIContext`
- **Load Scripts**: `bun run perf` and `bun run stress` are manual scripts, not part of the test suite

### Quality Features
- **TypeScript Strict Mode**: Full type checking enabled (`bun run type-check`)
- **Continuous Integration**: GitHub Actions runs the type check, the tests and the build

There is no linter configuration in the repository.

## 🚀 Runtime

- **Bun and Node.js**: Developed and tested with Bun; the build output in `dist/` is plain ESM that Node.js 18 or later can load
- **Event-driven**: Built on the `net` and `events` modules, one context per connection
- **No Runtime Dependencies**: Only development dependencies (TypeScript and type definitions)

### Monitoring
What `AGIConnectionManager.getStats()` reports: connections added in total, currently tracked, currently idle, errors seen, and the average response time over the last 100 responses. There is no metrics endpoint and no memory monitoring; export the numbers yourself if you need them.

## 📦 Deployment

The library is a TCP server and nothing more: it ships no Dockerfile, no HTTP health-check endpoint and no process manager configuration.

- **Shutdown**: Call `AGIServer.close()` from your own `SIGTERM`/`SIGINT` handler (`src/enhanced-example.ts` shows one)
- **Production Settings**: Set `NODE_ENV=production` or `commandTimeout`; the development default of 2 seconds is too short for real prompts (see the README)
- **Several Instances**: Every call is its own TCP connection and the library keeps no state between calls, so several instances can run side by side; distributing calls between them is up to the dialplan or a TCP load balancer

## 🔗 Integration Examples

### Basic Asterisk Integration
```
; extensions.conf
[default]
exten => 1000,1,AGI(agi://localhost:8090)
exten => 1000,n,Hangup()
```

### Advanced Features Usage
```typescript
import { AGITimeoutError, AGICommandError } from './src/index';

// Error handling with specific error types
context.streamFile('welcome')
  .then((response) => {
    if (response.isDeadChannel) {
      console.log('Caller hung up - no error');
      return;
    }
    // Continue processing...
  })
  .catch((error) => {
    if (error instanceof AGITimeoutError) {
      console.log('Command timed out');
    } else if (error instanceof AGICommandError) {
      console.log(`AGI error: ${error.code} - ${error.message}`);
    }
  });
```

See the README for installation, configuration and the details of timeouts and responses.
