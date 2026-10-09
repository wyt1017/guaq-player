// @meting/core 与 aes-js 均未随包提供类型声明，且仅在服务端 music.ts 内使用，
// 这里以宽松签名声明，避免污染渲染层的类型信息。
declare module '@meting/core' {
  export interface MetingSearchOptions {
    type?: number
    limit?: number
  }
  export interface MetingProvider {
    name: string
    // 上游对不同 provider 的 song 结构差异很大，此处按实际使用点自定义 provider.format
    format?: (t: never) => unknown
  }
  export default class Meting {
    constructor(server: string)
    provider: MetingProvider | null
    format(songs: boolean): void
    search(keyword: string, options?: MetingSearchOptions): Promise<string>
    song(id: string): Promise<string>
    album(id: string): Promise<string>
    artist(id: string): Promise<string>
    playlist(id: string): Promise<string>
    url(id: string, br?: number): Promise<string>
    lyric(id: string): Promise<string>
    pic(id: string, size?: number): Promise<string>
  }
}

declare module 'aes-js' {
  export const padding: {
    pkcs7: { pad(data: Uint8Array | ArrayBuffer): ArrayBuffer }
  }
  // 链式写法 `new aesjs.ModeOfOperation.ecb(key).encrypt(...)` 中的 new 作用在 ecb 上，
  // 且 aes-js 的构造函数会返回带 encrypt 的实例对象
  export const ModeOfOperation: {
    ecb: new (key: Uint8Array | ArrayBuffer) => {
      encrypt(data: Uint8Array | ArrayBuffer): ArrayBuffer
    }
  }
}
