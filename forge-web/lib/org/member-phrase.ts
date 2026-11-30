/** A fresh member phrase (§12.2): 24 English BIP-39 words, used with no passphrase. */
export async function newMnemonic24(): Promise<string> {
  await import('../auth/connect').then((m) => m.loadSdkLibrary())
  const evo = await import('@dashevo/evo-sdk')
  return (evo as unknown as { wallet: { generateMnemonic(p: { wordCount: number }): Promise<string> } }).wallet.generateMnemonic({ wordCount: 24 })
}
