import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { ApiError } from './api';
import { AccountPage, Audit, Costs, Team } from './pages/account';
import { ChooseAccount, ForgotPassword, Invite, ResetPassword, SignIn } from './pages/auth';
import { BillingPage } from './pages/billing';
import { Bookings } from './pages/bookings';
import { BotLayout } from './pages/bot';
import { BookingsTab } from './pages/bot-bookings';
import { Content } from './pages/bot-content';
import { Gaps } from './pages/bot-gaps';
import { Publish } from './pages/bot-publish';
import { Settings } from './pages/bot-settings';
import { Bots, NewBot } from './pages/bots';
import { Conversations } from './pages/conversations';
import { Inbox, Leads } from './pages/inbox';
import { Help } from './pages/help';
import { Insights } from './pages/insights';
import { Layout, NotFound } from './pages/layout';
import { PrivacyPage } from './pages/privacy';
import { SavedReplies } from './pages/saved-replies';
import { SignUp, VerifyEmail } from './pages/sign-up';
import { RouteError } from './ui';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // "No" answers (not found, not allowed) are final; network blips get one more try.
      retry: (count, err) =>
        !(err instanceof ApiError && err.status > 0 && err.status < 500) && count < 1,
      staleTime: 5_000,
    },
  },
});

const router = createBrowserRouter([
  { path: '/sign-in', element: <SignIn /> },
  { path: '/sign-up', element: <SignUp /> },
  { path: '/verify-email', element: <VerifyEmail /> },
  { path: '/forgot-password', element: <ForgotPassword /> },
  { path: '/reset-password', element: <ResetPassword /> },
  { path: '/invite', element: <Invite /> },
  // Public: each bot's privacy notice (no sign-in).
  { path: '/privacy/:handle', element: <PrivacyPage /> },
  {
    path: '/',
    element: <Layout />,
    // A page that crashes shows a friendly error with a way back, not a blank app.
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Bots /> },
      { path: 'choose-account', element: <ChooseAccount /> },
      { path: 'bots/new', element: <NewBot /> },
      {
        path: 'bots/:botId',
        element: <BotLayout />,
        children: [
          { index: true, element: <Content /> },
          { path: 'settings', element: <Settings /> },
          { path: 'bookings', element: <BookingsTab /> },
          { path: 'publish', element: <Publish /> },
          { path: 'gaps', element: <Gaps /> },
        ],
      },
      { path: 'inbox', element: <Inbox /> },
      // Before a chat's address: React Router prefers the fixed segment anyway.
      { path: 'inbox/saved-replies', element: <SavedReplies /> },
      { path: 'inbox/:conversationId', element: <Inbox /> },
      { path: 'leads', element: <Leads /> },
      // Each bot's bookings for a day, by resource (docs/BOOKINGS.md).
      { path: 'bookings', element: <Bookings /> },
      { path: 'conversations', element: <Conversations /> },
      { path: 'conversations/:conversationId', element: <Conversations /> },
      { path: 'insights', element: <Insights /> },
      { path: 'costs', element: <Costs /> },
      { path: 'team', element: <Team /> },
      { path: 'account', element: <AccountPage /> },
      { path: 'billing', element: <BillingPage /> },
      { path: 'audit', element: <Audit /> },
      { path: 'help', element: <Help /> },
    ],
  },
  { path: '*', element: <NotFound /> },
]);

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
