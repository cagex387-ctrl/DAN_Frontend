import Icon from './Icon';
import { useTheme, toggleTheme } from '../lib/theme';

export default function ThemeToggle({ className = 'icon-btn' }) {
  const theme = useTheme();
  const next = theme === 'light' ? 'dark' : 'light';
  return (
    <button type="button" className={className} onClick={toggleTheme} title={`Switch to ${next} mode${next === 'light' ? ' (better in sunlight)' : ''}`} aria-label={`Switch to ${next} mode`}>
      <Icon name={theme === 'light' ? 'moon' : 'sun'} />
    </button>
  );
}
