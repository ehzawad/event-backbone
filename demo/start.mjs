// Plain JavaScript on purpose: an older Node has to get far enough to be told that it is too old.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`This needs Node 22.18 or newer, because it runs TypeScript without a build step. You have ${process.versions.node}.`);
  process.exit(1);
}
await import('./server.ts');
