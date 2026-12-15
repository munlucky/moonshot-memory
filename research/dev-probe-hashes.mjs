// Self-contained SHA-256 digests of the 12 dev-probe sentences (raw, normalized, and per-line normalized)
// so overlap verification works even in environments without the external contract directory.
export const DEV_PROBE_REFERENCE_HASHES = [
  {
    id: 1,
    raw_sha256: 'f7b9a094b55cfaf8713e1356fec8f68faf982b205dbe8d25b5c5d4063cbf41c0',
    norm_sha256: '15a384b33d65d5e50807fdce5ee0d1dd07d562fa27030afd42430bdbac4b5671',
    line_norm_sha256s: ['15a384b33d65d5e50807fdce5ee0d1dd07d562fa27030afd42430bdbac4b5671']
  },
  {
    id: 2,
    raw_sha256: 'acdac7d69f4f8a35e12ef4095f83f8c2816d7f7856df9ddc5212ce0772446755',
    norm_sha256: '2be9a2ecfaffaf864cc2655b7c3467cf3f4bbc679e8aaba8676861d205dcf5fc',
    line_norm_sha256s: ['2be9a2ecfaffaf864cc2655b7c3467cf3f4bbc679e8aaba8676861d205dcf5fc']
  },
  {
    id: 3,
    raw_sha256: 'd328b663322cdb9e56fdc0cf860be671a285277e700f17646a4908d2dddf93da',
    norm_sha256: '28d6afd521aff896d973e4abc7cbb557b21fe30fb43f5440afff7fddb6ffdaf4',
    line_norm_sha256s: ['28d6afd521aff896d973e4abc7cbb557b21fe30fb43f5440afff7fddb6ffdaf4']
  },
  {
    id: 4,
    raw_sha256: '48458365c8beecd17400ff331d1abeaf28956307b80e96bc09574cdb7c117d7d',
    norm_sha256: '7da25969976fb672c9492af64970e566949d18b8a2cb5ba8d875c0417949d5ce',
    line_norm_sha256s: ['7da25969976fb672c9492af64970e566949d18b8a2cb5ba8d875c0417949d5ce']
  },
  {
    id: 5,
    raw_sha256: 'ddb4b3cb3bc2313327a94d60b079562b9c91b46505f24433e3bb321ca95a7f7c',
    norm_sha256: '113bd3e14413e35b78c897388deac54ad79fb92acb9526f785e09920265add2e',
    line_norm_sha256s: ['113bd3e14413e35b78c897388deac54ad79fb92acb9526f785e09920265add2e']
  },
  {
    id: 6,
    raw_sha256: 'cf7d967c65f14fbd1dff9030dc3d0c55d48adfb2f33345896abe456e161e582d',
    norm_sha256: '81602351394eb3c0749addfbe36f5d1197df2c848397320ec6b3327ea60d5e45',
    line_norm_sha256s: ['81602351394eb3c0749addfbe36f5d1197df2c848397320ec6b3327ea60d5e45']
  },
  {
    id: 7,
    raw_sha256: 'e72f88767fae6e7e7ae170a6dabaee27417e8e1619207733835420368efed39e',
    norm_sha256: '519fcc6a77c905cc1a7e45b01b146598ad83526bc44925f31a64d825d0fcb3b4',
    line_norm_sha256s: ['519fcc6a77c905cc1a7e45b01b146598ad83526bc44925f31a64d825d0fcb3b4']
  },
  {
    id: 8,
    raw_sha256: 'e3295a491566c2eeebe55d19b639cee88bae7aee66b7e719a9edba763a030888',
    norm_sha256: '20fa0dd4a9951876b738845ad8daac5f27de48c1015bbe44ec085f198a110ede',
    line_norm_sha256s: ['20fa0dd4a9951876b738845ad8daac5f27de48c1015bbe44ec085f198a110ede']
  },
  {
    id: 9,
    raw_sha256: '4ebb749609d7492266f62aa6bb2ffbfe8d80eb29925bd20bbbb5bddac8f2801e',
    norm_sha256: '15a384b33d65d5e50807fdce5ee0d1dd07d562fa27030afd42430bdbac4b5671',
    line_norm_sha256s: ['15a384b33d65d5e50807fdce5ee0d1dd07d562fa27030afd42430bdbac4b5671']
  },
  {
    id: 10,
    raw_sha256: 'e1b296711debeeb22ac010bbab0e5c4f9a49b3fac8cec2f99fe6901be3cbd2f5',
    norm_sha256: 'e896f2affb4e351abde4d8e5aff85d131ef32bbd2fec58403da86ffefb4328d2',
    line_norm_sha256s: ['e896f2affb4e351abde4d8e5aff85d131ef32bbd2fec58403da86ffefb4328d2']
  },
  {
    id: 11,
    raw_sha256: '7bb6a209dd031e2f825d622a3540306f719a9686e7a5988386ac86d9382dac71',
    norm_sha256: 'adbd5d173cc73d1081b00c951bfdcb1faad3c0539d6673fd4ec02428dbe13e5a',
    line_norm_sha256s: [
      '0392109b21a801eb399cc8e8a3c1dbb9cbd64175d1120e83fba0e900e4920bd1',
      '15a384b33d65d5e50807fdce5ee0d1dd07d562fa27030afd42430bdbac4b5671'
    ]
  },
  {
    id: 12,
    raw_sha256: 'a6fd5e4ad0aaf7dce87f6809200f0a15dbe7ecd525a3093a04a4b2b2c1e2522b',
    norm_sha256: 'b0a2462d93b506f27615d831de12f541c0f25724648b43d2dcc58ac7efc079e5',
    line_norm_sha256s: ['b0a2462d93b506f27615d831de12f541c0f25724648b43d2dcc58ac7efc079e5']
  }
]
