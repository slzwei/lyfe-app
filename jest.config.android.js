/**
 * Android-specific Jest config.
 *
 * Run with: npx jest --config jest.config.android.js
 *
 * Uses jest-expo/android preset so Platform.OS === 'android'.
 * Run platform-specific tests and exercise lead visibility and contact
 * authorization under both native lifecycle presets.
 */
module.exports = {
    ...require('./jest.config'),
    preset: 'jest-expo/android',
    displayName: 'Android',
    testPathIgnorePatterns: ['/node_modules/', '/.claude/'],
    testMatch: [
        '**/__tests__/constants/platform.android.test.ts',
        '**/__tests__/hooks/useLeadDetail.test.ts',
        '**/__tests__/screens/LeadDetailScreen.test.tsx',
        '**/__tests__/lib/verifyMktrContact.test.ts',
    ],
};
