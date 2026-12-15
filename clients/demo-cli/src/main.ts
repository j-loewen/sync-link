// npm run demo -- <command>: see USAGE in cli.ts.
import { runCli, type Io } from './cli';

/** Reads a line without echoing it (falls back to a plain line when stdin is not a terminal). */
function password(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  const stdin = process.stdin;
  return new Promise((resolve) => {
    let text = '';
    const raw = stdin.isTTY;
    if (raw) stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          if (raw) stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(text);
          return;
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f' || ch === '\b') text = text.slice(0, -1);
        else text += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const io: Io = {
  out: (line) => console.log(line),
  password,
  untilInterrupted: () =>
    new Promise((resolve) => {
      // The live connection's timers do not keep Node running; this does, until Ctrl+C.
      const keep = setInterval(() => undefined, 1 << 30);
      process.once('SIGINT', () => {
        clearInterval(keep);
        resolve();
      });
    }),
};

process.exitCode = await runCli(process.argv.slice(2), io);
