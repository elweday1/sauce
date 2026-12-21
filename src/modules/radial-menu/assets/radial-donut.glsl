// Flowerfield Hollow Donut & Right-Edge Left-Facing Semicircular Arch Frosted Glass Backdrop Shader
// Bundled asset of `src/modules/radial-menu` (`assets/radial-donut.glsl`).
// Exact annulus / left-facing 180-deg arch SDF: 100% transparent unblurred pass-through outside
// the outer rim AND inside the center hole, with deep creamy multi-tap bokeh frost, subtle edge
// refraction, adaptive dark/light smoked readability tint, and crisp 1px specular rims.

uniform float half_mode;
uniform float inner_ratio;
uniform float edge_pad;
uniform float tint_alpha;
uniform float rim_strength;
uniform float light_mode;

const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);

float sd_annulus_only(vec2 pos, vec2 size_geo, float pad_px, float ratio, float is_half) {
    if (is_half >= 0.5) {
        // Right-edge flush left-facing semicircle: center sits literally on the right bezel (x = size_geo.x).
        vec2 center = vec2(size_geo.x, size_geo.y * 0.5);
        float outer_r = min(size_geo.x - pad_px, size_geo.y * 0.5 - pad_px);
        float inner_r = outer_r * ratio;
        float mid_r = 0.5 * (outer_r + inner_r);
        float half_w = 0.5 * (outer_r - inner_r);
        vec2 p = pos - center;
        return abs(length(p) - mid_r) - half_w;
    }
    vec2 center = size_geo * 0.5;
    float outer_r = min(center.x, center.y) - pad_px;
    float inner_r = outer_r * ratio;
    float mid_r = 0.5 * (outer_r + inner_r);
    float half_w = 0.5 * (outer_r - inner_r);
    vec2 p = pos - center;
    return abs(length(p) - mid_r) - half_w;
}

vec4 backdrop_color(vec2 coords_geo, vec2 size_geo) {
    vec2 pos = coords_geo * size_geo;
    float pad_px = (edge_pad > 0.001) ? edge_pad : 2.0;
    float ratio = (inner_ratio > 0.05 && inner_ratio < 0.90) ? inner_ratio : 0.42;
    float is_half = step(0.5, half_mode);

    float d_ann = sd_annulus_only(pos, size_geo, pad_px, ratio, is_half);
    float d_shape = (is_half >= 0.5) ? max(d_ann, pos.x - size_geo.x) : d_ann;
    float px = 1.0 / max(sauce_scale, 0.5);
    float mask = 1.0 - smoothstep(-0.65 * px, 0.45 * px, d_shape);
    if (mask <= 0.001) {
        return vec4(0.0);
    }

    // Use curved annulus distance for optical bevel & specular rim so the flat right-bezel edge
    // merges seamlessly into the physical chassis edge without a fake bright bar against the bezel.
    float dist_in = max(-d_ann, 0.0);

    float e = 0.75;
    vec2 g = vec2(
        sd_annulus_only(pos + vec2(e, 0.0), size_geo, pad_px, ratio, is_half)
            - sd_annulus_only(pos - vec2(e, 0.0), size_geo, pad_px, ratio, is_half),
        sd_annulus_only(pos + vec2(0.0, e), size_geo, pad_px, ratio, is_half)
            - sd_annulus_only(pos - vec2(0.0, e), size_geo, pad_px, ratio, is_half)
    );
    float g_len = length(g);
    vec2 grad_out = (g_len > 1e-4) ? (g / g_len) : vec2(-1.0, 0.0);

    // Delicate physical optical meniscus right near the rims; velvety multi-tap bokeh frost across the band body.
    float rim_u = clamp(1.0 - dist_in / 11.0, 0.0, 1.0);
    vec2 refract_shift = grad_out * (rim_u * rim_u * 4.2);

    // 9-tap circular bokeh blur on top of Dual-Kawase for deep creamy Flowerfield frost over text & bright scenes.
    float r1 = 7.5;
    float r2 = 13.5;
    vec3 blur_col = sauce_sample_blur(refract_shift) * 0.24
        + (sauce_sample_blur(refract_shift + vec2( r1,  0.0))
         + sauce_sample_blur(refract_shift + vec2(-r1,  0.0))
         + sauce_sample_blur(refract_shift + vec2( 0.0,  r1))
         + sauce_sample_blur(refract_shift + vec2( 0.0, -r1))) * 0.11
        + (sauce_sample_blur(refract_shift + vec2( r2 * 0.707,  r2 * 0.707))
         + sauce_sample_blur(refract_shift + vec2(-r2 * 0.707,  r2 * 0.707))
         + sauce_sample_blur(refract_shift + vec2( r2 * 0.707, -r2 * 0.707))
         + sauce_sample_blur(refract_shift + vec2(-r2 * 0.707, -r2 * 0.707))) * 0.08;

    float rim_crystal = smoothstep(0.62, 1.0, rim_u) * 0.16;
    vec3 rgb = (rim_crystal > 0.005)
        ? mix(blur_col, sauce_sample_sharp(refract_shift), rim_crystal)
        : blur_col;

    // Preserve natural wallpaper color bloom through the frost without garish oversaturation.
    float sat = clamp(max(sauce_saturation * 0.82, 1.24), 1.15, 1.45);
    float luma = dot(rgb, LUMA_W);
    rgb = clamp(mix(vec3(luma), rgb, sat), 0.0, 1.0);

    // Adaptive Flowerfield smoked-glass veil so crisp white glyphs pop over any wallpaper.
    float bg_luma = dot(sauce_sample_ambient(vec2(0.0)), LUMA_W);
    float is_light = clamp(light_mode, 0.0, 1.0);
    float base_tint = (tint_alpha > 0.001) ? clamp(tint_alpha, 0.05, 0.75) : 0.36;

    if (is_light < 0.5) {
        float eff_tint = clamp(base_tint + smoothstep(0.45, 0.92, bg_luma) * 0.24, 0.22, 0.64);
        vec3 smoke = vec3(0.085, 0.095, 0.118);
        rgb = mix(rgb, smoke, eff_tint);
    } else {
        float eff_tint = clamp(base_tint + (1.0 - smoothstep(0.10, 0.52, bg_luma)) * 0.22, 0.28, 0.66);
        vec3 frost_veil = vec3(0.95, 0.96, 0.985);
        rgb = mix(rgb, frost_veil, eff_tint);
    }

    // Crisp 1px specular hairline border tracing BOTH the outer circle and the inner hollow hole.
    float p_rim = (rim_strength > 0.001) ? rim_strength : 1.0;
    float rim_line = exp(-pow(dist_in / (0.95 + 0.16 * px), 2.0));
    float soft_bevel = exp(-pow(max(dist_in - 1.5, 0.0) / 3.2, 2.0)) * 0.14;

    vec2 light_dir = normalize(vec2(-0.56, -0.83));
    float lobe_tl = pow(clamp(dot(grad_out, light_dir), 0.0, 1.0), 1.65);
    float lobe_br = pow(clamp(dot(grad_out, -light_dir), 0.0, 1.0), 1.9);

    vec3 rim_col = (is_light < 0.5) ? vec3(1.0) : vec3(0.18, 0.20, 0.24);
    float rim_gain = (0.24 + 0.34 * lobe_tl + 0.22 * lobe_br) * p_rim;
    rgb = mix(rgb, rim_col, clamp(rim_line * rim_gain + soft_bevel * (0.25 + 0.45 * lobe_tl) * p_rim, 0.0, 0.72));

    if (sauce_noise > 0.0) {
        rgb += (sauce_hash12(gl_FragCoord.xy) - 0.5) * sauce_noise;
    }

    rgb = clamp(rgb, 0.0, 1.0);
    return vec4(rgb * mask, mask);
}
