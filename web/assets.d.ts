declare module "*.jpg" { const url: string; export default url; }
declare module "*.png" { const url: string; export default url; }
declare module "*.html" { const page: import("bun").HTMLBundle; export default page; }
