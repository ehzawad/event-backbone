/** Runs `stop` once when the process is asked to end, and makes sure that it does end. */
export function onStop(stop: () => Promise<void>): void {
  let stopping = false;
  const end = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 25_000).unref();
    stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
  // Started by another process: tell it that we are not hanging, and go when it goes.
  if (process.send) {
    setInterval(() => process.connected && process.send!('alive'), 1_000).unref();
    process.on('disconnect', end);
  }
}
