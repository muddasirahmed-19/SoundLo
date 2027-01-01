class ImpulseNoiseSuppressor extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const inputChannels = inputs[0] || [];
    const outputChannels = outputs[0] || [];
    if (!inputChannels.length) {
      outputChannels.forEach(channel => channel.fill(0));
      return true;
    }

    outputChannels.forEach((output, channelIndex) => {
      const input = inputChannels[Math.min(channelIndex, inputChannels.length - 1)];
      output.set(input);
      for (let index = 2; index < input.length - 2; index += 1) {
        const sample = input[index];
        const before = input[index - 1];
        const after = input[index + 1];
        const deviation = Math.abs(sample - (before + after) / 2);
        const neighborMagnitude = Math.max(
          Math.abs(input[index - 2]),
          Math.abs(before),
          Math.abs(after),
          Math.abs(input[index + 2])
        );
        if (
          Math.abs(sample) > 0.15 &&
          Math.abs(sample) > neighborMagnitude * 1.5 + 0.08 &&
          deviation > 0.2 &&
          Math.abs(before - after) < deviation * 1.5
        ) {
          output[index] = (before + after) / 2;
        }
      }
    });
    return true;
  }
}

registerProcessor('soundlo-impulse-noise-suppressor', ImpulseNoiseSuppressor);
