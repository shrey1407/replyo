const PRODUCTS = [
  { name: 'Indigo cotton kurta', price: '₹1,499' },
  { name: 'Block-print kurta', price: '₹1,799' },
  { name: 'Linen kurta, sand', price: '₹2,199' },
  { name: 'Festive silk kurta', price: '₹3,499' },
];

export default function Home() {
  return (
    <>
      <h1>Handmade kurtas</h1>
      <p>Questions about sizes, delivery or your order? The chat in the corner answers.</p>
      <ul className="shop-grid">
        {PRODUCTS.map((product) => (
          <li key={product.name} className="shop-card">
            <h3>{product.name}</h3>
            <p className="shop-price">{product.price}</p>
          </li>
        ))}
      </ul>
    </>
  );
}
