/** HOW-141: `import pack from "./.build/assets.pack" with { type: "file" }` is the embedded file's path */
declare module "*.pack" {
  const path: string;
  export default path;
}
