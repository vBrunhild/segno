/** A prompt in its own file, imported with `{ type: "text" }`. */
declare module "*.md" {
  const text: string;
  export default text;
}
