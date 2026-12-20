//go:build !windows && !linux && !darwin

package install

// Boshqa tizimlar uchun layout.ForOS o'rnatish manzilini bermaydi.
func clearHubStatus(string) error { return nil }
