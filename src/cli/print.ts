import { constants, fstatSync, writeSync } from 'node:fs'

// console.log creates process.stdout, and for a pipe that loads the network stack. A pipe or a file takes the same
// bytes directly. A console keeps console.log, because only the stream converts text for it.
export function print(text: string) {
  let data: Buffer|undefined
  try {
    // isFIFO() is always false on Windows, although the mode says that this is a pipe.
    const kind = fstatSync(1).mode & constants.S_IFMT
    if (kind===constants.S_IFIFO || kind===constants.S_IFREG) data = Buffer.from(text+'\n')
  } catch { /* console.log decides */ }
  if (!data) return console.log(text)
  let at = 0
  try { while (at<data.length) at += writeSync(1,data,at) }
  catch (error) {
    // A reader that went away is ignored, as console.log does. A full non-blocking pipe needs the stream.
    if ((error as NodeJS.ErrnoException).code==='EAGAIN')
      process.stdout.once('error',()=>{}).write(data.subarray(at))
  }
}
