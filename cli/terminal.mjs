export function stageOutput(io, stream = process.stdout, env = process.env) {
  const animated = io.interactive && stream.isTTY && env.TERM !== 'dumb' && !env.CI;
  return async (label, operation, accepted = () => true) => {
    if (!animated) {
      io.print(label);
      return operation(() => {});
    }

    const frames = ['|', '/', '-', '\\'];
    let frame = 0;
    let text = label;
    let width = 0;
    function draw() {
      const max = Math.max(1, (stream.columns || 80) - 1);
      const line = (frames[frame++ % frames.length] + ' ' + text).slice(0, max);
      stream.write('\r' + line.padEnd(Math.min(max, width)));
      width = line.length;
    }
    function clear() {
      clearInterval(timer);
      process.removeListener('SIGINT', interrupt);
      stream.write('\r' + ' '.repeat(width) + '\r');
    }
    function interrupt() {
      clear();
      stream.write('\n');
      process.exitCode = 130;
    }
    const timer = setInterval(draw, 130);
    process.once('SIGINT', interrupt);
    draw();
    let completed = false;
    try {
      const result = await operation(next => { text = next; });
      completed = accepted(result);
      return result;
    } finally {
      clear();
      io.print((completed ? '[OK] ' : '[Failed] ') + text);
    }
  };
}
