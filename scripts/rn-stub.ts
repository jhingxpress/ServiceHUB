// Minimal react-native stub for CI tests that import src/lib modules
// under tsx (no Metro/RN runtime). Web flavour: no native storage import.
export const Platform = {
  OS: 'web',
  select: (o: any) => (o && (o.web !== undefined ? o.web : o.default)),
};
export default {};
