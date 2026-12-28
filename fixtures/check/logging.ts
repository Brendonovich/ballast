export function logThings() {
  console.log("direct");
  globalThis.console.warn("global");
  process.stdout.write("stdout bypass");
  console.error("direct error");
}
