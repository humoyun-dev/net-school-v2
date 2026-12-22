//go:build !contract

package main

// command ishlab chiqarish binarida: argumentsiz server, boshqa har qanday argument — noma’lum buyruq (2). MeshCentral sinov
// drayveri faqat `-tags contract` bilan yig‘iladi (contract.go).
func command(args []string) (bool, int) {
	if len(args) == 0 {
		return false, 0
	}
	return false, 2
}
