// How the commands end. On macOS a pipe takes what a process writes asynchronously, 64 KB at a time, so `process.exit`
// right after a write drops whatever the pipe hasn't taken yet: a long reply read through a pipe (`| jq`, an agent's
// shell) came out cut short at 65,536 bytes.

/** Exits with `code` once everything written to stdout and stderr so far has been handed to the system. */
export function exitWhenWritten(code: number): void {
  let open = 2;
  // A write's callback runs after every earlier write on that stream, also when the reader went away (EPIPE).
  const done = () => {
    open -= 1;
    if (open === 0) process.exit(code);
  };
  process.stdout.write("", done);
  process.stderr.write("", done);
}
