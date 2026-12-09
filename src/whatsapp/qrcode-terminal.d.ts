declare module 'qrcode-terminal' {
  const qr: {
    generate(input: string, opts?: { small?: boolean }, cb?: (output: string) => void): void;
  };
  export default qr;
}
