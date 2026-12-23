export const haloFragment = `
  uniform mat4 uHaloFromCamera;
  uniform vec2 uFrustum;
  uniform float uTime;
  uniform float uGlow;
  varying vec2 vScreen;

  void main() {
    // Intersect a camera ray with the halo's bounding ellipsoid in local space.
    vec3 extent = vec3(9.3, 6.4, 3.7);
    vec3 eye = uHaloFromCamera[3].xyz / extent;
    vec3 ray = normalize(mat3(uHaloFromCamera) * vec3(vScreen * uFrustum, -1.0)) / extent;
    float a = dot(ray, ray);
    float b = dot(eye, ray);
    float c = dot(eye, eye) - 1.0;
    float discriminant = b * b - a * c;
    if (discriminant <= 0.0) discard;
    float root = sqrt(discriminant);
    float near = max(0.0, (-b - root) / a);
    float far = (-b + root) / a;
    if (far <= near) discard;

    // Accumulate the bright band and a wider scattering shoulder in the same pass.
    float stepSize = (far - near) / float(HALO_STEPS);
    float fog = 0.0;
    float core = 0.0;
    for (int i = 0; i < HALO_STEPS; i++) {
      vec3 point = eye + ray * (near + (float(i) + 0.5) * stepSize);
      float edge = max(0.0, 1.0 - dot(point, point));
      float radial = length(point.xy) - 0.61;
      float height = point.z * point.z;
      float drift = 0.79 + 0.21 * sin(point.x * 4.0 + point.y * 3.0 + uTime * 0.19);
      fog += exp(-radial * radial * 9.0 - height * 3.0) * edge;
      core += exp(-radial * radial * 51.0 - height * 8.0) * edge * drift;
    }
    float scatter = stepSize * (fog * 0.11 + core * 0.38);
    float alpha = (1.0 - exp(-scatter)) * uGlow;
    vec3 light = mix(vec3(0.13, 0.34, 0.27), vec3(0.27, 0.65, 0.47),
      clamp(core / max(fog, 0.001), 0.0, 1.0));
    gl_FragColor = vec4(light, alpha);
  }
`;
