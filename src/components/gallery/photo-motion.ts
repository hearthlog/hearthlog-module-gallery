/** The grid and viewer use the same local rendition. Never fetch an image for a transition. */
let opening: { id: string; url: string; time: number } | undefined;
let flight: Animation | undefined;
let movingId = '';

function allowed() {
    return document.documentElement.hasAttribute('data-stor-motion') &&
        !!Element.prototype.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function thumbnail(id: string) {
    for (const tile of document.querySelectorAll<HTMLElement>('[data-photo-id="' + CSS.escape(id) + '"]')) {
        const image = tile.querySelector('img');
        if (!image?.naturalWidth || !tile.offsetWidth || tile.classList.contains('selected')) continue;
        const box = tile.getBoundingClientRect();
        if (box.bottom <= 0 || box.top >= innerHeight || box.left >= innerWidth || box.right <= 0) continue;
        let clipped = false;
        for (let p = tile.parentElement; p; p = p.parentElement) {
            if (getComputedStyle(p).overflowY === 'visible') continue;
            const clip = p.getBoundingClientRect();
            if (box.bottom <= clip.top || box.top >= clip.bottom) { clipped = true; break; }
        }
        if (!clipped) return { box, image };
    }
}

export function rememberPhoto(id: string) {
    opening = undefined;
    if (!allowed()) return;
    const url = thumbnail(id)?.image.currentSrc;
    if (url) opening = { id, url, time: performance.now() };
}

export function takePreview(id: string) {
    const source = opening;
    opening = undefined;
    return source?.id === id && performance.now() - source.time < 800 && allowed() ? source.url : '';
}

export function cancelPhoto() {
    flight?.cancel();
}

export function movePhoto(id: string, enter: boolean) {
    const current = flight?.effect instanceof KeyframeEffect && flight.effect.target;
    const interrupted = movingId === id && current instanceof HTMLElement ? current.getBoundingClientRect() : undefined;
    cancelPhoto();
    if (!allowed()) return;
    const frame = document.querySelector<HTMLElement>('[data-gallery-stage] .viewer-frame:not(.zoomed)');
    const tile = thumbnail(id);
    if (!frame || !tile) return;
    const live = frame.querySelector<HTMLImageElement>('.viewer-image');
    if (!live) return;
    const image = live.naturalWidth ? live : tile.image;
    const area = frame.getBoundingClientRect();
    const fit = Math.min(area.width / image.naturalWidth, area.height / image.naturalHeight);
    const width = image.naturalWidth * fit, height = image.naturalHeight * fit;
    if (!width || !height) return;
    const left = area.left + (area.width - width) / 2, top = area.top + (area.height - height) / 2;
    const copy = new Image();
    copy.src = image.currentSrc;
    copy.alt = '';
    copy.inert = true;
    Object.assign(copy.style, {
        position: 'fixed', pointerEvents: 'none', left: left + 'px', top: top + 'px',
        width: width + 'px', height: height + 'px', maxWidth: 'none', maxHeight: 'none',
        zIndex: 'calc(var(--stor-layer-sheet-content) + 1)',
    });
    document.body.appendChild(copy);
    const crop = (box: DOMRect) => {
        const scale = Math.max(box.width / width, box.height / height);
        const dx = box.x + box.width / 2 - left - width / 2;
        const dy = box.y + box.height / 2 - top - height / 2;
        const x = Math.max(0, (width - box.width / scale) / 2);
        const y = Math.max(0, (height - box.height / scale) / 2);
        return {
            transform: `translate(${dx}px,${dy}px) scale(${scale})`,
            clipPath: `inset(${y}px ${x}px round ${8 / scale}px)`,
        };
    };
    const full = { transform: 'translate(0px,0px) scale(1)', clipPath: 'inset(0px 0px round 3px)' };
    const small = crop(tile.box);
    const start = interrupted ? crop(interrupted) : enter ? small : full;
    const animation = copy.animate([start, enter ? full : small], {
        duration: enter ? 285 : 190, easing: 'cubic-bezier(.18,.76,.22,1)',
    });
    flight = animation;
    movingId = id;
    if (enter) live.style.opacity = '0';
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    const stop = () => animation.cancel();
    preference.addEventListener('change', stop);
    window.addEventListener('resize', stop);
    if (enter) window.addEventListener('pointerdown', stop, true);
    const finish = () => {
        copy.remove();
        if (flight === animation) flight = undefined;
        live.style.removeProperty('opacity');
        preference.removeEventListener('change', stop);
        window.removeEventListener('resize', stop);
        window.removeEventListener('pointerdown', stop, true);
    };
    void animation.finished.then(finish, finish);
}
