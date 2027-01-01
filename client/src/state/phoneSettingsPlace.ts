/**
 * The section of the Settings the phone is on, for its one title row: the page
 * gives its name and the way back to the index, the shell draws both where every
 * other surface has its name and its back arrow.
 */
import { create } from 'zustand';

interface PhoneSettingsPlace { title: string; back: () => void }

export const usePhoneSettingsPlace = create<{ place: PhoneSettingsPlace | null }>(() => ({ place: null }));
