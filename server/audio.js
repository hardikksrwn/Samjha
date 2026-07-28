// Gemini's TTS models return raw PCM (no container), described by a mimeType
// like "audio/L16;codec=pcm;rate=24000". Browsers can't play raw PCM directly
// via <audio>/new Audio(), so we prepend a standard 44-byte WAV header before
// sending it to the client - turns it into a normal playable .wav file.
function parseSampleRate(mimeType) {
  const match = /rate=(\d+)/.exec(mimeType || "");
  return match ? parseInt(match[1], 10) : 24000;
}

function pcmToWav(pcmBuffer, sampleRate, channels = 1, bitDepth = 16) {
  const blockAlign = (channels * bitDepth) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

module.exports = { parseSampleRate, pcmToWav };
