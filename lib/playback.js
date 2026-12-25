// Works out how much of the agent's speech the other person has actually heard.
//
// Twilio plays audio more slowly than the model produces it. After each chunk we send Twilio a
// named "mark", and Twilio returns it once that chunk has been played.

const BYTES_PER_MS = 8; // 8 kHz mu-law audio is one byte per sample

const isUnfinished = (item) => item.heardBytes < item.sentBytes;

export class PlaybackTracker {
  #items = []; // oldest first: { itemId, contentIndex, sentBytes, heardBytes }

  /** Records a chunk sent to Twilio and returns the mark name to send after it. */
  sent(itemId, contentIndex, base64Audio) {
    let item = this.#items.at(-1);
    if (item?.itemId !== itemId) {
      item = { itemId, contentIndex, sentBytes: 0, heardBytes: 0 };
      this.#items.push(item);
    }
    item.sentBytes += Buffer.byteLength(base64Audio, "base64");
    return `${itemId}:${item.sentBytes}`;
  }

  /** Twilio has played everything up to this mark. */
  heard(markName) {
    const split = String(markName).lastIndexOf(":");
    const item = this.#items.find((i) => i.itemId === markName.slice(0, split));
    if (!item) return; // from audio that was already cleared
    item.heardBytes = Math.max(item.heardBytes, Number(markName.slice(split + 1)) || 0);
    // Keep the newest item even when it is fully heard, because more of it may still be coming.
    this.#items = this.#items.filter((i) => isUnfinished(i) || i === this.#items.at(-1));
  }

  get isPlaying() {
    return this.#items.some(isUnfinished);
  }

  /** Forgets everything unplayed. Returns what each unfinished item needs to be cut down to. */
  interrupt() {
    const unfinished = this.#items.filter(isUnfinished).map(({ itemId, contentIndex, heardBytes }) => ({
      itemId,
      contentIndex,
      heardMs: Math.floor(heardBytes / BYTES_PER_MS),
    }));
    this.#items = [];
    return unfinished;
  }
}
