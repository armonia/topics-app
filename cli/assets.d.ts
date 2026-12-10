// Text assets embedded in the compiled CLI (`import x from "./f.txt" with { type: "text" }`).
declare module "*.txt" {
  const content: string;
  export default content;
}
