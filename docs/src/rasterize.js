const { Resvg } = require('@resvg/resvg-js');
const fs = require('fs');
const [,, inSvg, outPng, zoomArg] = process.argv;
const zoom = parseFloat(zoomArg || '2');
const svg = fs.readFileSync(inSvg, 'utf8');
const resvg = new Resvg(svg, {
  fitTo: { mode: 'zoom', value: zoom },
  font: { loadSystemFonts: true },
  background: '#020617',
});
const png = resvg.render().asPng();
fs.writeFileSync(outPng, png);
console.log(`rendered ${outPng} (${png.length} bytes)`);
