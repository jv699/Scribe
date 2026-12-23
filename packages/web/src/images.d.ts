/** An imported image is its address: the bundler copies the file and names it. */
declare module "*.png" {
  const address: string;
  export default address;
}
