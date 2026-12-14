/// <reference types="vite/client" />

declare module "#mvcc-wasm-server" {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module "*.wasm?url" {
  const url: string;
  export default url;
}

declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
