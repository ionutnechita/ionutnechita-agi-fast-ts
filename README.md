# AGI Fast TypeScript

Modern, high-performance TypeScript implementation of AGI (Asterisk Gateway Interface) server for telephony applications.

## Features

- 🔷 **Full TypeScript support** with comprehensive type definitions
- ⚡ **Modern Promise-based API** with async/await support
- 🛡️ **Enhanced error handling** with dead channel detection and typed errors
- 🔄 **Strict command sequencing**: commands are queued and sent one at a time
- 🧪 **Tested against real sockets**, including every response form in Asterisk's `res_agi.c`
- 📦 **Built with Bun** for lightning-fast development and testing
- 🎯 **Parameter preparation** with default values and formatters
- 🌐 **Configurable host binding** for flexible deployment

## Installation

To work on the library itself, clone the repository and install the
development dependencies:

```bash
bun install
```

To use it from another project, add it as a dependency (for example
`bun add github:ionutnechita/ionutnechita-agi-fast-ts`) and import from
`@ionutnechita/agi-fast-ts`. Under Bun the TypeScript sources are used
directly. Node.js (18 or newer) loads the ES module bundle in `dist/`, which
is not kept in git: it is produced by `bun run build` and is part of a packed
or published package, so a Node project installing straight from git has to
run the build in the installed package first.

The examples below import from `./src/index`, as you would inside this
repository; in another project import from `@ionutnechita/agi-fast-ts`.

## Usage

### Basic Example

```typescript
import { AGIServer, AGIContext } from './src/index';

const handler = (context: AGIContext) => {
  context.onEvent('variables')
    .then((vars) => {
      console.log('AGI Variables:', vars);
      return context.streamFile('beep');
    })
    .then((result) => {
      return context.setVariable('RESULT', 'success');
    })
    .then(() => {
      return context.close();
    })
    .catch((err) => {
      console.error('AGI Error:', err);
      context.close();
    });
};

const agi = new AGIServer(handler, { port: 8090, debug: true });
agi.init();
```

### Server Configuration

Configure the server with various options:

```typescript
const agi = new AGIServer(handler, {
  port: 8090,           // Port to bind to (default: 8090)
  host: '0.0.0.0',      // Host address to bind (default: 'localhost')
  debug: true,          // Enable debug logging (default: false)
  logger: (message, data) => console.log(message, data), // Receives the messages of the server and its contexts (default: console)
  commandTimeout: 60000 // How long to wait for a command's response, in ms
});
```

`maxRetries` and `retryDelay` can be set the same way. They only apply to a
command that could not be written to the socket. A command is never sent
again after a response (whatever its code), a timeout or an unparseable
response, because Asterisk has received it and may have executed it. The
codes Asterisk sends are in `AGIResponseCode`: 200, 510 (invalid or unknown
command), 511 (not permitted on a dead channel) and 520 (invalid command
syntax). A handler may be an
`async` function. If it throws or rejects, the server emits `handlerError`
(with the error and the context) and closes that connection; without a
listener the error is passed to the `logger` function, or written to
`console.error` when there is none. The `logger` function also receives the
"listening" message that `init()` otherwise prints with `console.log`, and
the messages of every context (as `"<LEVEL> [<connection id>] <message>"`
with the details as second argument) instead of the lines a context
otherwise writes to the console. Without a `logger` function nothing changes.

### Shutting down

`close()` stops the server from accepting connections and closes the calls
that are in progress; commands they were waiting on reject with
`AGIConnectionError`. The returned promise resolves when everything is closed:

```typescript
process.on('SIGTERM', async () => {
  await agi.close();
  process.exit(0);
});
```

### Timeouts and development mode

The default command timeout depends on the environment:

| Environment | Default `commandTimeout` |
| --- | --- |
| `NODE_ENV` unset, `development` or `dev`, or `AGI_DEV_MODE` set | 2000 ms |
| anything else (for example `NODE_ENV=production`) | 30000 ms |

The timeout covers the whole execution of a command in Asterisk, so
`streamFile` of a long prompt or `dial` need a timeout longer than the audio
or the ring time. **Set `NODE_ENV=production`, the `commandTimeout` option or
the `AGI_COMMAND_TIMEOUT` environment variable (milliseconds) when talking to
a real Asterisk**; the 2 second development default is only suitable for
trying things out.

The table holds when the TypeScript sources are run with Bun. In the Node.js
bundle (`dist/`) the value of `NODE_ENV` is fixed when the bundle is built:
`bun build` puts `production` in its place, so under Node.js the defaults are
the production ones whatever `NODE_ENV` is, and only `AGI_DEV_MODE` selects
development mode.

A command that times out rejects with `AGITimeoutError`. It is not sent
again, because Asterisk is still executing it; its late response is discarded
when it arrives.

Other environment variables: `AGI_MOCK_MODE` makes every command return a
simulated response and closes incoming connections, `AGI_SHOW_TIMEOUTS` logs
timeouts in development mode.

## Development Commands

```bash
bun run dev          # Run example server with watch mode
bun run build        # Build for production
bun run type-check   # Run TypeScript type checking
bun run test         # Run tests
bun run test:watch   # Run tests in watch mode
```

## AGI Commands

All AGI commands are fully typed and available:

### Basic Commands
- `answer()` - Answer the channel
- `hangup()` - Hang up the channel
- `noop()` - No operation

### Variable Commands
- `getVariable(name)` - Get channel variable
- `setVariable(name, value)` - Set channel variable
- `getFullVariable(name, channel?)` - Get full variable

### Audio Commands
- `streamFile(filename, escapeDigits?)` - Stream audio file
- `recordFile(filename, format?, escapeDigits?, timeout?, ...)` - Record audio
- `controlStreamFile(...)` - Stream with control

### Say Commands
- `sayNumber(number, escapeDigits?)` - Say number
- `sayAlpha(text, escapeDigits?)` - Say alphabetically
- `sayDate(date, escapeDigits?)` - Say date
- `sayTime(time, escapeDigits?)` - Say time
- `sayDigits(digits, escapeDigits?)` - Say digits

### Input Commands
- `getData(filename, timeout?, maxDigits?)` - Get DTMF input
- `waitForDigit(timeout)` - Wait for single digit
- `receiveChar(timeout)` - Receive character

### Database Commands
- `databaseGet(family, key)` - Get database value
- `databasePut(family, key, value)` - Put database value
- `databaseDel(family, key)` - Delete database entry

### And many more...

### Responses

Every command resolves with an `AGIResponse`:

```typescript
const response = await context.getVariable('CALLERID(num)');
response.code;    // 200
response.result;  // '1' (the text after "result=")
response.value;   // '1000' (the text in parentheses, if any)
response.endpos;  // playback position, for commands that report "endpos="
```

Responses with a code of 400 or above reject with `AGICommandError`
(`error.code`, `error.command`), except "511 ... dead channel", which resolves
with `response.isDeadChannel === true`. For a "520 Invalid command syntax"
response the usage text sent by Asterisk is in
`error.details.response.usage`.

### Command arguments

- Commands are sent strictly one at a time. Calling several commands without
  awaiting them is safe: they are queued in call order.
- A command or argument containing a line break is rejected with
  `AGIValidationError`, because it would be executed by Asterisk as a second
  command. A NUL character is rejected the same way, because Asterisk would
  drop everything after it. Do not pass untrusted text to `exec()` or `sendCommand()` without
  checking it for other characters that matter to the dialplan application
  you call.
- Arguments that the library quotes (for example the value of `setVariable`,
  the file name of `streamFile`, the message of `verbose`) have quotes and
  backslashes escaped. Other arguments are sent as given and are split on
  spaces by Asterisk.

## Asterisk Configuration

Add to your `extensions.conf`:

```
[default]
exten => 1000,1,AGI(agi://localhost:8090)
```

## Events

The context emits several events:

```typescript
context.on('variables', (vars) => {
  // Called when AGI variables are received
});

context.on('response', (response) => {
  // Called for each command response
});

context.on('hangup', () => {
  // Called when channel hangs up
});

context.on('error', (err) => {
  // Called on errors
});

context.on('close', () => {
  // Called when connection closes
});
```

## Type Safety

Full TypeScript support with IntelliSense:

```typescript
import { AGIServer, AGIContext, AGIResponse } from './src/index';

const handler = (context: AGIContext) => {
  // All methods are fully typed
  context.streamFile('hello-world')
    .then((response: AGIResponse) => {
      console.log(`Code: ${response.code}, Result: ${response.result}`);
    });
};
```

## Testing

Run tests to verify functionality:

```bash
bun test
```

The suite covers command formatting and, over real loopback TCP connections,
response parsing, partial frames, hangups, timeouts and command queueing.
GitHub Actions runs the type check, the tests and the build on every push.

## Architecture

- `src/index.ts` - Main exports and public API
- `src/agi-server.ts` - AGI server implementation with connection handling
- `src/agi-context.ts` - AGI context with all commands and enhanced error handling
- `src/types.ts` - Complete TypeScript type definitions
- `src/commands.ts` - All 47 AGI command definitions with parameter rules
- `src/agi-errors.ts` - Comprehensive error classes
- `src/logger.ts` - Structured logging system
- `src/enhanced-commands.ts` - Command helpers with argument validation
- `src/connection-manager.ts` - Optional registry of active contexts
- `src/mock-context.ts` - Context that answers with simulated responses
- `test/` - Test suite (`bun test`)

## Error Handling

Enhanced error handling with specific error types:

```typescript
import { AGIError, AGITimeoutError, AGICommandError, AGIConnectionError } from './src/agi-errors';

context.streamFile('audio-file')
  .then((response) => {
    if (response.isDeadChannel) {
      console.log('Channel was hung up during playback');
      // Handle gracefully without throwing error
    }
  })
  .catch((error) => {
    if (error instanceof AGITimeoutError) {
      console.log('Command timed out');
    } else if (error instanceof AGICommandError) {
      console.log(`AGI command failed: ${error.code}`);
    }
  });
```

## License

MIT
