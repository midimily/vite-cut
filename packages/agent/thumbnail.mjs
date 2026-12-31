import { requireThat } from './policy.mjs';

// Only handle the baseline JPEGs produced by our two local sample encoders.
// The pixels are already oriented. Discard APP/COM markers including the
// small EXIF block ImageIO may create even on a freshly rasterized picture.
export function thumbnail(jpeg) {
  const valid=ok=>requireThat(ok,'invalid_thumbnail');
  valid(Buffer.isBuffer(jpeg) && jpeg.length>=6 && jpeg.length<=2*1024*1024 &&
    jpeg.readUInt16BE(0)===0xffd8 && jpeg.readUInt16BE(jpeg.length-2)===0xffd9);
  let start=2,size=false;
  const chunks=[jpeg.subarray(0,2)];
  while(start+4<=jpeg.length) {
    valid(jpeg[start]===0xff);
    const marker=jpeg[start+1],length=jpeg.readUInt16BE(start+2);
    const end=start+2+length;
    valid(length>=2 && end<=jpeg.length);
    if(marker===0xc0) {
      valid(length>=8);
      const h=jpeg.readUInt16BE(start+5),w=jpeg.readUInt16BE(start+7);
      valid(w>0 && h>0 && w<=1024 && h<=1024);
      size=true;
    }
    if(marker===0xda) {
      valid(size);
      for(let i=end;i<jpeg.length-2;i++) if(jpeg[i]===0xff) {
        const next=jpeg[++i];
        valid(next===0 || (next>=0xd0 && next<=0xd7));
      }
      return Buffer.concat([...chunks,jpeg.subarray(start)]);
    }
    if (marker!==0xfe && !(marker>=0xe0 && marker<=0xef)) chunks.push(jpeg.subarray(start,end));
    start=end;
  }
  valid(false);
}
