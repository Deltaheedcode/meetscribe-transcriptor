// Paleta de 12 colores de alto contraste para identificar asistentes en UI y PDF
const SPEAKER_COLORS = [
  {
    id: 'blue',
    label: 'Azul Real',
    hex: '#2563EB',
    bg: '#EFF6FF',
    border: '#BFDBFE',
    text: '#1D4ED8'
  },
  {
    id: 'emerald',
    label: 'Esmeralda',
    hex: '#059669',
    bg: '#ECFDF5',
    border: '#A7F3D0',
    text: '#047857'
  },
  {
    id: 'amber',
    label: 'Ámbar',
    hex: '#D97706',
    bg: '#FFFBEB',
    border: '#FDE68A',
    text: '#B45309'
  },
  {
    id: 'violet',
    label: 'Violeta',
    hex: '#7C3AED',
    bg: '#F5F3FF',
    border: '#DDD6FE',
    text: '#6D28D9'
  },
  {
    id: 'rose',
    label: 'Carmesí',
    hex: '#E11D48',
    bg: '#FFF1F2',
    border: '#FECDD3',
    text: '#BE123C'
  },
  {
    id: 'cyan',
    label: 'Turquesa',
    hex: '#0891B2',
    bg: '#ECFEFF',
    border: '#A5F3FC',
    text: '#0E7490'
  },
  {
    id: 'orange',
    label: 'Naranja',
    hex: '#EA580C',
    bg: '#FFF7ED',
    border: '#FED7AA',
    text: '#C2410C'
  },
  {
    id: 'indigo',
    label: 'Índigo',
    hex: '#4F46E5',
    bg: '#EEF2FF',
    border: '#C7D2FE',
    text: '#4338CA'
  },
  {
    id: 'green',
    label: 'Verde Bosque',
    hex: '#16A34A',
    bg: '#F0FDF4',
    border: '#BBF7D0',
    text: '#15803D'
  },
  {
    id: 'pink',
    label: 'Magenta',
    hex: '#DB2777',
    bg: '#FDF2F8',
    border: '#FBCFE8',
    text: '#BE185D'
  },
  {
    id: 'teal',
    label: 'Verde Azulado',
    hex: '#0D9488',
    bg: '#F0FDFA',
    border: '#99F6E4',
    text: '#0F766E'
  },
  {
    id: 'purple',
    label: 'Púrpura',
    hex: '#9333EA',
    bg: '#FAF5FF',
    border: '#E9D5FF',
    text: '#7E22CE'
  }
];

function getColorForIndex(index) {
  return SPEAKER_COLORS[index % SPEAKER_COLORS.length];
}

function getColorByHexOrId(value, fallbackIndex = 0) {
  if (!value) return getColorForIndex(fallbackIndex);
  const found = SPEAKER_COLORS.find(
    (c) => c.id === value || c.hex.toLowerCase() === String(value).toLowerCase()
  );
  if (found) return found;
  if (/^#[0-9A-Fa-f]{6}$/.test(value)) {
    return {
      id: 'custom',
      label: 'Personalizado',
      hex: value,
      bg: '#F8FAFC',
      border: '#CBD5E1',
      text: value
    };
  }
  return getColorForIndex(fallbackIndex);
}

module.exports = {
  SPEAKER_COLORS,
  getColorForIndex,
  getColorByHexOrId
};
