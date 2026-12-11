// Holds "the current" value of something that is replaced over time, such as
// the intercom of the latest WebRTC session. set() returns a release function
// that clears the slot only if the value is still the current one, so an old
// session closing late can't wipe out a newer session's value.
export class CurrentSlot<T> {
    current: T | undefined;

    set(value: T): () => void {
        this.current = value;
        return () => {
            if (this.current === value)
                this.current = undefined;
        };
    }
}
