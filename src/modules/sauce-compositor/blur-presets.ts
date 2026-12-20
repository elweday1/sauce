/**
 * Curated GLSL presets for the compositor's `BlurKernel` shader slot.
 *
 * Each preset defines `vec4 blur_kernel(vec2 uv, vec2 half_pixel, float offset)`
 * and samples via `sample_linear(uv)`. The compositor handles linearisation on
 * the first downsample pass and gamma-encoding on the final upsample pass.
 */

export interface BlurKernelPreset {
	id: string;
	label: string;
	description: string;
	/** GLSL kernel source; `null` clears the slot back to the built-in Dual-Kawase blur. */
	source: string | null;
}

export const BLUR_KERNEL_PRESETS: readonly BlurKernelPreset[] = [
	{
		id: 'default',
		label: 'Default Kawase',
		description: 'Built-in Dual-Kawase multi-pass backdrop blur',
		source: null
	},
	{
		id: 'soft-frosted',
		label: 'Soft Frosted',
		description: 'Wide 9-tap Gaussian-weighted blur for creamy frosted glass',
		source: `vec4 blur_kernel(vec2 uv, vec2 half_pixel, float offset) {
    vec2 s = half_pixel * offset * 1.45;
    vec4 sum = sample_linear(uv) * 4.0;
    sum += sample_linear(uv + vec2( s.x,  0.0)) * 2.0;
    sum += sample_linear(uv + vec2(-s.x,  0.0)) * 2.0;
    sum += sample_linear(uv + vec2( 0.0,  s.y)) * 2.0;
    sum += sample_linear(uv + vec2( 0.0, -s.y)) * 2.0;
    sum += sample_linear(uv + vec2( s.x,  s.y));
    sum += sample_linear(uv + vec2(-s.x,  s.y));
    sum += sample_linear(uv + vec2( s.x, -s.y));
    sum += sample_linear(uv + vec2(-s.x, -s.y));
    return sum / 16.0;
}`
	},
	{
		id: 'crisp-box',
		label: 'Crisp Glass',
		description: 'Tight 5-tap blur that keeps silhouettes readable behind surfaces',
		source: `vec4 blur_kernel(vec2 uv, vec2 half_pixel, float offset) {
    vec2 s = half_pixel * offset * 0.65;
    vec4 sum = sample_linear(uv) * 4.0;
    sum += sample_linear(uv + vec2(-s.x,  s.y));
    sum += sample_linear(uv + vec2( s.x,  s.y));
    sum += sample_linear(uv + vec2( s.x, -s.y));
    sum += sample_linear(uv + vec2(-s.x, -s.y));
    return sum / 8.0;
}`
	},
	{
		id: 'chromatic',
		label: 'Subtle Chromatic',
		description: 'Soft 5-tap blur with a delicate horizontal RGB prism fringe',
		source: `vec4 blur_kernel(vec2 uv, vec2 half_pixel, float offset) {
    vec2 s = half_pixel * offset;
    vec2 ca = vec2(half_pixel.x * offset * 1.8, 0.0);
    vec4 r = (sample_linear(uv + ca) * 4.0
        + sample_linear(uv + ca + vec2(-s.x,  s.y))
        + sample_linear(uv + ca + vec2( s.x,  s.y))
        + sample_linear(uv + ca + vec2( s.x, -s.y))
        + sample_linear(uv + ca + vec2(-s.x, -s.y))) / 8.0;
    vec4 g = (sample_linear(uv) * 4.0
        + sample_linear(uv + vec2(-s.x,  s.y))
        + sample_linear(uv + vec2( s.x,  s.y))
        + sample_linear(uv + vec2( s.x, -s.y))
        + sample_linear(uv + vec2(-s.x, -s.y))) / 8.0;
    vec4 b = (sample_linear(uv - ca) * 4.0
        + sample_linear(uv - ca + vec2(-s.x,  s.y))
        + sample_linear(uv - ca + vec2( s.x,  s.y))
        + sample_linear(uv - ca + vec2( s.x, -s.y))
        + sample_linear(uv - ca + vec2(-s.x, -s.y))) / 8.0;
    return vec4(r.r, g.g, b.b, g.a);
}`
	}
];

export function findBlurKernelPreset(id: string | undefined | null): BlurKernelPreset | undefined {
	if (!id) return undefined;
	return BLUR_KERNEL_PRESETS.find((p) => p.id === id);
}

export function blurKernelPresetsPayload(activePreset: string) {
	return {
		preset: activePreset,
		presets: BLUR_KERNEL_PRESETS.map(({ id, label, description }) => ({
			id,
			label,
			description
		}))
	};
}
