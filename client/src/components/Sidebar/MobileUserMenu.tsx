/**
 * The user menu in the phone's title sheet (USERMENU-09): the same body as the
 * desktop card's, with its data read here, so only while the sheet is open.
 */
import { useIdentityMenuData } from '@/hooks/useIdentityMenuData';
import { UserMenuBody, type UserMenuBodyProps } from './UserMenuBody';

export function MobileUserMenu(props: Omit<UserMenuBodyProps, 'data' | 'isMobile'>) {
  return <UserMenuBody {...props} data={useIdentityMenuData()} isMobile />;
}
