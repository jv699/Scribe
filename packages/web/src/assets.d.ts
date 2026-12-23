/** An imported image or font is its address: the bundler copies the file and names it. */
declare module "*.png" {
  const address: string;
  export default address;
}

declare module "*.woff2" {
  const address: string;
  export default address;
}
